// Meal reminders while the app is closed.
// Every 5 minutes: for each person who turned notifications on, if one of their meal
// times (내 정보 → 복용 시간) has just come in their time zone and something for that
// meal is still not marked, send one Web Push to each of their devices.
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { defineSecret, defineString } from "firebase-functions/params";
import { logger } from "firebase-functions";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import webpush from "web-push";
import { runReminders } from "./run-reminders.js";
import { runPromo, PROMO_FEED, PROMO_LISTS } from "./run-promo.js";
import { signupStats } from "../../src/admin-stats.js";

initializeApp();
const db = getFirestore();
const VAPID_PRIVATE_KEY = defineSecret("VAPID_PRIVATE_KEY");
const VAPID_PUBLIC_KEY = defineString("VAPID_PUBLIC_KEY");

export const mealReminders = onSchedule(
  { schedule: "every 5 minutes", timeZone: "Asia/Seoul", region: "asia-northeast3", secrets: [VAPID_PRIVATE_KEY], memory: "256MiB", timeoutSeconds: 120, maxInstances: 1 },
  async () => {
    webpush.setVapidDetails("https://vitaday.web.app", VAPID_PUBLIC_KEY.value(), VAPID_PRIVATE_KEY.value());
    const sent = await runReminders({
      db, now: new Date(), log: logger, stamp: () => FieldValue.serverTimestamp(),
      send: (sub, payload) => webpush.sendNotification(sub, payload, { TTL: 3600, urgency: "high" })
    });
    if (sent) logger.info("reminders sent", { sent });
  }
);

// New iHerb Korea promo codes, looked up in the daytime from a blog's RSS feed and the code tables of other sites.
export const promoWatch = onSchedule(
  { schedule: "7 8-22 * * *", timeZone: "Asia/Seoul", region: "asia-northeast3", secrets: [VAPID_PRIVATE_KEY], memory: "256MiB", timeoutSeconds: 120, maxInstances: 1 },
  async () => {
    webpush.setVapidDetails("https://vitaday.web.app", VAPID_PUBLIC_KEY.value(), VAPID_PRIVATE_KEY.value());
    const page = async (url) => {
      const r = await fetch(url, { headers: { "User-Agent": "PromoCodeReader/1.0" }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`${new URL(url).hostname} ${r.status}`);
      return r.text();
    };
    const sent = await runPromo({
      db, now: new Date(), log: logger, stamp: () => FieldValue.serverTimestamp(),
      fetchFeed: () => page(PROMO_FEED),
      fetchLists: async () => {
        const [table, ...others] = await Promise.all([page(PROMO_LISTS.table), ...PROMO_LISTS.others.map((u) => page(u).catch((e) => { logger.warn("promo list failed", { message: e.message }); return ""; }))]);
        return { table, others };
      },
      send: (sub, payload) => webpush.sendNotification(sub, payload, { TTL: 6 * 3600, urgency: "normal" })
    });
    if (sent) logger.info("promo notices sent", { sent });
  }
);

// 관리자 → 사용자 통계. Only the app's admins (config/admins) may call it; it returns
// counts and a short recent list with masked e-mail addresses, never raw account data.
export const adminStats = onCall({ region: "asia-northeast3", memory: "256MiB", timeoutSeconds: 60, maxInstances: 2 }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  const admins = await db.collection("config").doc("admins").get();
  const uids = admins.exists ? admins.data().uids || [] : [];
  if (!uids.includes(req.auth.uid)) throw new HttpsError("permission-denied", "관리자만 볼 수 있어요.");
  const users = [];
  let page;
  do {
    page = await getAuth().listUsers(1000, page && page.pageToken);
    for (const r of page.users) {
      const m = r.metadata || {};
      const t = (v) => (v ? new Date(v).getTime() : null);
      users.push({
        uid: r.uid, name: r.displayName || "", email: r.email || "",
        provider: (r.providerData[0] && r.providerData[0].providerId) || "기타",
        created: t(m.creationTime), lastActive: t(m.lastRefreshTime) || t(m.lastSignInTime)
      });
    }
  } while (page.pageToken);
  const [fams, push, checkins] = await Promise.all([
    db.collection("families").select("members").get(),
    db.collectionGroup("push").select().get(),
    db.collectionGroup("checkins").select().get()
  ]);
  const familyUsers = new Set(fams.docs.flatMap((d) => d.get("members") || [])).size;
  const owners = (snap) => new Set(snap.docs.map((d) => d.ref.parent.parent && d.ref.parent.parent.id)).size;
  return signupStats({ users, families: fams.size, familyUsers, pushUsers: owners(push), healthUsers: owners(checkins) });
});
