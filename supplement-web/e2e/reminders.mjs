// The server's reminder pass, run for real against the Firestore emulator with a fake push
// service. Three-person cases cover time zones, 다시 알림 and 재고 알림.
import { createRequire } from "module";
import { runReminders } from "../functions/src/run-reminders.js";
import { runPromo } from "../functions/src/run-promo.js";
const require = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("run through the emulator: npm run e2e");
initializeApp({ projectId: "demo-supplement" });
const db = getFirestore();
await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-supplement/databases/(default)/documents`, { method: "DELETE" });

let failed = 0;
const check = (name, ok, extra = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " — " + extra}`); };
const times = { morning: 480, lunch: 750, dinner: 1140 };
async function person(uid, settings, stock = 100) {
  const u = db.doc(`users/${uid}`);
  await u.collection("meta").doc("settings").set({ mealTimes: times, ...settings });
  await u.collection("items").doc("i1").set({ name: "오메가3", productId: "omega", perDose: 1, meals: ["lunch"], days: [1, 2, 3, 4, 5, 6, 7], createdDay: 1 });
  await u.collection("inventory").doc("omega").set({ count: stock });
  await u.collection("push").doc("d").set({ endpoint: uid, keys: {} });
}
await db.doc("products/omega").set({ name: "오메가3" });
await person("paris", { tz: "Europe/Paris" });
await person("seoul", { tz: "Asia/Seoul" });
await person("again", { tz: "Europe/Paris", remindAgain: 60 });
await person("done", { tz: "Europe/Paris", remindAgain: 60 });
await person("low", { tz: "Europe/Paris" }, 5);
await person("lowoff", { tz: "Europe/Paris", lowAlert: false }, 5);
// a Family sharing 12: 1 a day each is 6 days, though 12 days for one person alone
await person("fam1", { tz: "Europe/Paris" }, 999);
await db.doc("families/f").set({ members: ["fam1", "fam2"] });
await db.doc("families/f/inventory/omega").set({ count: 12 });
await db.doc("families/f/status/fam2").set({ use: { omega: 1 } });
await person("gone", { tz: "Europe/Paris" });

const run = async (iso) => {
  const out = [];
  await runReminders({ db, now: new Date(iso), stamp: () => new Date(), log: { warn() {}, error: (m, x) => out.push({ to: "ERROR", x }) },
    send: async (sub, payload) => {
      if (sub.endpoint === "gone") throw Object.assign(new Error("gone"), { statusCode: 410 });
      out.push({ to: sub.endpoint, ...JSON.parse(payload) });
    } });
  return out;
};
const J = JSON.stringify;
const meal = (o) => o.filter((x) => x.meal).map((x) => x.to).sort().join();

let o = await run("2026-01-10T03:31:00Z"); // 12:31 Seoul, 04:31 Paris
check("Seoul lunch goes only to the person in Seoul", meal(o) === "seoul", J(o));
o = await run("2026-01-10T11:31:00Z"); // 12:31 Paris, 20:31 Seoul
check("Paris lunch goes to the people in Paris, not Seoul", meal(o) === "again,done,fam1,low,lowoff,paris", J(o));
check("payload carries the meal and local day for the 먹었어요 button", o.find((x) => x.to === "paris").day === Math.floor(Date.UTC(2026, 0, 10) / 864e5), J(o));
check("low stock: told once with days left; family use counts; off means off",
  o.filter((x) => x.tab === "low").map((x) => x.to + ":" + /(\d+)일 치/.exec(x.body)[1]).sort().join() === "fam1:6,low:5", J(o.filter((x) => x.tab === "low")));
check("an unsubscribed device is forgotten", !(await db.doc("users/gone/push/d").get()).exists);
check("nothing is sent twice", (await run("2026-01-10T11:36:00Z")).length === 0);
await db.doc("users/done/logs/x").set({ day: Math.floor(Date.UTC(2026, 0, 10) / 864e5), key: "ex-i1", status: "TAKEN" });
o = await run("2026-01-10T12:32:00Z"); // an hour after lunch in Paris
check("다시 알림: only who turned it on and still hasn't taken it", meal(o) === "again" && /^아직 안 드셨어요/.test(o[0].title), J(o));
check("다시 알림 is not repeated", (await run("2026-01-10T12:37:00Z")).length === 0);
o = await run("2026-01-11T11:31:00Z");
check("next day: lunch again, low stock not repeated within a week", meal(o).includes("low") && !o.some((x) => x.tab === "low"), J(o));

// ---- 할인 코드: a new post in the feed reaches only the people who asked
const item = (n, title, code, date) => `<item><title><![CDATA[${title}]]></title><link>https://blog.naver.com/b/${n}</link><description>코드는 ${code}</description><pubDate>${date}</pubDate></item>`;
let feed = item(1, "아이허브 20% 할인(1월 12일까지)", "FIRST20", "Fri, 09 Jan 2026 09:00:00 +0900");
let lists;
const promo = async (iso) => {
  const out = [];
  await runPromo({ db, now: new Date(iso), stamp: () => new Date(), fetchFeed: async () => feed, fetchLists: lists && (async () => lists), log: { warn() {}, error: (m, x) => out.push({ to: "ERROR", x }) },
    send: async (sub, payload) => { out.push({ to: sub.endpoint, ...JSON.parse(payload) }); } });
  return out;
};
await person("wants", { tz: "Asia/Seoul", promoAlert: true }, 12);
check("first look only fills the list", (await promo("2026-01-10T01:07:00Z")).length === 0 && (await db.doc("config/promo").get()).data().codes[0].code === "FIRST20");
feed = item(2, "아이허브 30% 할인(1월 15일까지)", "NEW30", "Sat, 10 Jan 2026 10:00:00 +0900") + feed;
o = await promo("2026-01-10T02:07:00Z");
check("a new code is announced only to who turned it on, as a per-product ceiling, with what runs out soon",
  o.length === 1 && o[0].to === "wants" && /제품별 최대 30%/.test(o[0].title) && /NEW30 · 1월 15일까지/.test(o[0].body) && /오메가3/.test(o[0].body) && o[0].tab === "promo", J(o));
check("announced once", (await promo("2026-01-10T03:07:00Z")).length === 0);
await person("low2", { tz: "Europe/Paris" }, 5);
o = await run("2026-01-10T11:31:00Z");
check("a low-stock notice mentions the live code", /NEW30, 제품별 최대 30%/.test((o.find((x) => x.to === "low2" && x.tab === "low") || {}).body || ""), J(o));
feed = "<rss></rss>";
await promo("2026-01-11T03:07:00Z");
check("an empty feed doesn't wipe what we have", (await db.doc("config/promo").get()).data().codes.length === 2);
lists = { table: "JAN25 모든 상품 최대 25% 할인 ~26/01/20 (01:59) ONLY40 모든 상품 40% 할인 ~26/01/20 (23:59)", others: ["2026년 1월 16일 JAN25 추가"] };
o = await promo("2026-01-15T23:07:00Z");
check("a code the blog missed comes from the tables, if a second site has it", o.length === 1 && o[0].to === "wants" && /JAN25 · 1월 20일 01:59까지/.test(o[0].body), J(o));
check("and is announced once", (await promo("2026-01-16T04:07:00Z")).length === 0 && (await db.doc("config/promo").get()).data().codes.filter((c) => c.code === "JAN25").length === 1);
feed = item(3, "아이허브 25% 할인(1월 20일까지)", "JAN25", "Sat, 17 Jan 2026 10:00:00 +0900");
check("nor again when the blog posts the same code", (await promo("2026-01-17T02:07:00Z")).length === 0 && (await db.doc("config/promo").get()).data().codes.filter((c) => c.code === "JAN25").map((c) => c.link + c.till).join() === "https://blog.naver.com/b/301:59");
process.exit(failed ? 1 : 0);
