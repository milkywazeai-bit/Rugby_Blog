// Reads the blog's RSS feed for new iHerb Korea promo codes, keeps a year of them in
// config/promo, and tells the people who asked (settings.promoAlert) about a new one.
import { parsePromoFeed, mergePromos, currentPromo, promoGrade, GRADE_TEXT, endText } from "../../src/promo.js";
import { localParts, lowStock } from "../../src/reminders.js";
import { dailyUseAll } from "../../src/schedule.js";
import { stockFor } from "./run-reminders.js";

export const PROMO_FEED = "https://rss.blog.naver.com/skckckskckck.xml";
const SOON_DAYS = 30; // worth buying during a sale

export async function runPromo({ db, now, fetchFeed, send, log, stamp }) {
  const { day } = localParts(now, "Asia/Seoul");
  const ref = db.collection("config").doc("promo");
  const snap = await ref.get();
  const before = snap.exists ? snap.data().codes || [] : [];
  const told = snap.exists ? snap.data().told || "" : "";
  const found = parsePromoFeed(await fetchFeed());
  if (!found.length) { log.warn("promo feed had no codes"); return 0; }
  const codes = mergePromos(before, found, day);
  const promo = currentPromo(codes, day);
  const key = promo ? promo.link || promo.code : "";
  // Only a post from the last few days is news; the first run just fills the list.
  const isNews = snap.exists && promo && key !== told && day - promo.posted <= 3;
  await ref.set({ codes, told: promo ? key : told, checkedAt: stamp() });
  if (!isNews) return 0;

  const grade = promoGrade(codes, promo, day);
  const products = new Map((await db.collection("products").select("name").get()).docs.map((p) => [p.id, p.data().name]));
  const byUser = new Map();
  for (const d of (await db.collectionGroup("push").get()).docs) {
    const uid = d.ref.parent.parent.id;
    byUser.set(uid, [...(byUser.get(uid) || []), d]);
  }
  let sent = 0;
  for (const [uid, devices] of byUser) {
    try {
      const user = db.collection("users").doc(uid);
      const settings = (await user.collection("meta").doc("settings").get()).data() || {};
      if (settings.promoAlert !== true) continue;
      const [cycle, items] = await Promise.all([user.collection("meta").doc("cycle").get(), user.collection("items").get()]);
      const mine = dailyUseAll({ cycle: cycle.exists ? cycle.data() : null, extras: items.docs.map((d) => ({ id: d.id, ...d.data() })) });
      const { counts, use } = await stockFor(db, uid, mine);
      const soon = lowStock({ mine, use, counts, day, below: SOON_DAYS }).map((r) => products.get(r.pid)).filter(Boolean);
      const body = [`${promo.code} · ${endText(promo)}${promo.appOnly ? " · 앱 전용" : ""}`, GRADE_TEXT[grade] || "",
        soon.length ? `한 달 안에 떨어져요: ${soon.slice(0, 3).join(", ")}${soon.length > 3 ? ` 외 ${soon.length - 3}개` : ""}` : ""].filter(Boolean).join(" · ");
      const payload = JSON.stringify({ title: `아이허브 할인 코드가 떴어요 (제품별 최대 ${promo.percent}%)`, body, tag: "promo", url: "./?tab=promo", tab: "promo" });
      for (const dev of devices) {
        const { endpoint, keys } = dev.data();
        try { await send({ endpoint, keys }, payload); sent++; }
        catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) await dev.ref.delete();
          else log.warn("push failed", { uid, status: err.statusCode });
        }
      }
    } catch (err) { log.error("promo notice failed", { uid, message: err.message }); }
  }
  return sent;
}
