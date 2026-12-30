// One pass over everyone with notifications on: meal reminders (with an optional second one)
// and a low-stock notice. Kept apart from the scheduler so it can be run against the
// Firestore emulator with a fake `send` (see e2e/reminders.mjs).
import { localParts, dueReminders, sentKey, mealReminder, lowStock, lowStockMessage } from "../../src/reminders.js";
import { dailyUseAll } from "../../src/schedule.js";
import { currentPromo } from "../../src/promo.js";

// Shared stock and everyone's daily use when the person is in a Family, else their own.
export async function stockFor(db, uid, mine) {
  const fam = (await db.collection("families").where("members", "array-contains", uid).limit(1).get()).docs[0];
  const inv = await (fam ? fam.ref : db.collection("users").doc(uid)).collection("inventory").get();
  const counts = Object.fromEntries(inv.docs.map((d) => [d.id, d.data().count]));
  const use = { ...mine };
  if (fam) {
    const members = fam.data().members || [];
    for (const s of (await fam.ref.collection("status").get()).docs) {
      if (s.id === uid || !members.includes(s.id)) continue;
      for (const [pid, n] of Object.entries(s.data().use || {})) if (typeof n === "number") use[pid] = (use[pid] || 0) + n;
    }
  }
  return { counts, use };
}

export async function runReminders({ db, now, send, log, stamp }) {
  const subs = await db.collectionGroup("push").get();
  const byUser = new Map();
  for (const d of subs.docs) {
    const uid = d.ref.parent.parent.id;
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(d);
  }
  let products = null;
  let sent = 0;

  async function deliver(uid, devices, message) {
    const payload = JSON.stringify(message);
    for (const dev of devices) {
      const { endpoint, keys } = dev.data();
      try {
        await send({ endpoint, keys }, payload);
        sent++;
      } catch (err) {
        // The device unsubscribed or the browser data was cleared: forget it.
        if (err.statusCode === 404 || err.statusCode === 410) await dev.ref.delete();
        else log.warn("push failed", { uid, status: err.statusCode });
      }
    }
  }

  for (const [uid, devices] of byUser) {
    try {
      const user = db.collection("users").doc(uid);
      const settingsSnap = await user.collection("meta").doc("settings").get();
      const settings = settingsSnap.exists ? settingsSnap.data() : {};
      const { day, minutes } = localParts(now, settings.tz || "Asia/Seoul");
      const due = dueReminders(settings, minutes);
      if (!due.length) continue;
      const sentRef = user.collection("meta").doc("pushlog");
      const sentLog = (await sentRef.get()).data() || {};
      const todo = due.filter((r) => !sentLog[sentKey(day, r)]);
      if (!todo.length) continue;
      const [cycleSnap, itemsSnap, logsSnap] = await Promise.all([
        user.collection("meta").doc("cycle").get(),
        user.collection("items").get(),
        user.collection("logs").where("day", "==", day).get()
      ]);
      if (!products) {
        products = new Map((await db.collection("products").select("name").get()).docs.map((p) => [p.id, p.data().name]));
      }
      const cycle = cycleSnap.exists ? cycleSnap.data() : null;
      const extras = itemsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const logged = new Set(logsSnap.docs.map((d) => d.data().key || ("ex-" + d.data().itemId)));
      const nameOf = (e) => (e.productId && products.get(e.productId))
        || (e.itemId && extras.find((x) => x.id === e.itemId)?.name) || e.label || "영양제";
      const mark = {};
      for (const r of todo) {
        mark[sentKey(day, r)] = true;
        const m = mealReminder({ cycle, extras, settings, day, meal: r.meal, logged, nameOf });
        if (!m) continue;
        await deliver(uid, devices, {
          title: r.round > 1 ? `아직 안 드셨어요 · ${m.title}` : m.title, body: m.body, tag: m.tag, url: "./", meal: r.meal, day
        });
      }
      // Once a day, along with the first reminder that comes due.
      const lowSent = { ...(sentLog.lowSent || {}) };
      let lowDay = sentLog.lowDay ?? null;
      if (settings.lowAlert !== false && lowDay !== day) {
        lowDay = day;
        const mine = dailyUseAll({ cycle, extras });
        const { counts, use } = await stockFor(db, uid, mine);
        const rows = lowStock({ mine, use, counts, lowSent, day });
        if (rows.length) {
          const promoSnap = await db.collection("config").doc("promo").get();
          const promo = promoSnap.exists ? currentPromo(promoSnap.data().codes, day) : null;
          await deliver(uid, devices, { ...lowStockMessage(rows, (pid) => products.get(pid) || "영양제", promo), url: "./?tab=low", tab: "low" });
          for (const r of rows) lowSent[r.pid] = day;
        }
      }
      for (const pid of Object.keys(lowSent)) if (day - lowSent[pid] > 30) delete lowSent[pid];
      // Keep the log small: only the last few days.
      const keep = Object.fromEntries(Object.entries(sentLog).filter(([k]) => /^\d+_/.test(k) && parseInt(k, 10) >= day - 2));
      await sentRef.set({ ...keep, ...mark, lowDay, lowSent, updatedAt: stamp() });
    } catch (err) {
      log.error("reminder failed", { uid, message: err.message });
    }
  }
  return sent;
}
