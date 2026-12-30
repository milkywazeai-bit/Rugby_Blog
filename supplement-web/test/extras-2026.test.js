import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { zoneOffset, zoneLabel } from "../src/tz.js";
import { packList } from "../src/travel.js";
import { dueReminders, sentKey, lowStock, lowStockMessage } from "../src/reminders.js";

test("zone labels: Korean city names and the offset of that date", () => {
  const winter = new Date(Date.UTC(2026, 0, 10)), summer = new Date(Date.UTC(2026, 6, 10));
  assert.equal(zoneLabel("Europe/Paris", winter), "파리 (UTC+1)");
  assert.equal(zoneLabel("Europe/Paris", summer), "파리 (UTC+2)");
  assert.equal(zoneOffset("America/New_York", winter), "UTC-5");
  assert.equal(zoneOffset("Asia/Kolkata", winter), "UTC+5:30");
  assert.equal(zoneLabel("America/Argentina/Buenos_Aires", winter), "Buenos Aires (UTC-3)");
});

test("packList counts real days, skips what was taken today, and flags shortages", () => {
  const e = (productId, amount) => ({ productId, amount, name: productId });
  const entriesFor = (d) => (d % 2 ? [e("A", 2), e("B", 1)] : [e("A", 2)]); // B every other day
  // trip 102..105, today 100: A 8, B 2 (103, 105); A uses 2 today (pending) + 2 tomorrow first
  const rows = packList({ start: 102, end: 105, today: 100, entriesFor, pendingToday: [e("A", 2)], counts: { A: 10, B: 30 } });
  assert.deepEqual(rows.map((r) => [r.key, r.need, r.left, r.short]), [["A", 8, 6, 2], ["B", 2, 29, 0]]);
  // leaving today: only what is still pending counts for today
  assert.deepEqual(packList({ start: 101, end: 101, today: 101, entriesFor, pendingToday: [e("B", 1)], counts: {} }).map((r) => [r.key, r.need, r.left]), [["B", 1, null]]);
});

test("a second reminder only when turned on, with its own sent key", () => {
  const s = { mealTimes: { morning: 480, lunch: 750, dinner: 1140 } };
  assert.deepEqual(dueReminders(s, 755), [{ meal: "lunch", round: 1 }]);
  assert.deepEqual(dueReminders(s, 812), []);
  assert.deepEqual(dueReminders({ ...s, remindAgain: 60 }, 812), [{ meal: "lunch", round: 2 }]);
  assert.deepEqual(dueReminders({ ...s, remindAgain: 7 }, 757), [{ meal: "lunch", round: 1 }]); // not an allowed value
  assert.equal(sentKey(5, { meal: "lunch", round: 1 }), "5_lunch"); // same key as before this change
  assert.equal(sentKey(5, { meal: "lunch", round: 2 }), "5_lunch_2");
});

test("low stock: my products under 10 days, once a week", () => {
  const base = { mine: { A: 1, B: 1, C: 1 }, use: { A: 2, B: 1, C: 1, Z: 5 }, counts: { A: 18, B: 10, Z: 1 }, day: 100 };
  assert.deepEqual(lowStock(base), [{ pid: "A", days: 9 }]); // B has exactly 10 days, C has no count, Z isn't mine
  assert.deepEqual(lowStock({ ...base, lowSent: { A: 95 } }), []);
  assert.equal(lowStock({ ...base, lowSent: { A: 93 } }).length, 1);
  assert.match(lowStockMessage([{ pid: "A", days: 0 }], () => "오메가3").body, /^오메가3 다 떨어짐/);
});

// The service worker itself, in a stand-in for the browser.
function loadSw(openClients = []) {
  const on = {}, shown = [], opened = [];
  const self = {
    addEventListener: (t, f) => { on[t] = f; }, location: { origin: "https://x" }, skipWaiting() {},
    registration: { scope: "https://x/", showNotification: async (title, o) => { shown.push({ title, ...o }); } },
    clients: { matchAll: async () => openClients, openWindow: async (u) => { opened.push(u); }, claim() {} }
  };
  vm.runInNewContext(fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), { self, caches: {}, fetch() {}, URL, Promise });
  const fire = async (type, ev) => { let p; on[type]({ ...ev, waitUntil: (x) => { p = x; } }); await p; };
  return { fire, shown, opened };
}

test("service worker: meal notices get a button; tapping it asks the app to mark the meal", async () => {
  const sw = loadSw();
  await sw.fire("push", { data: { json: () => ({ title: "t", body: "b", tag: "meal-lunch", url: "./", meal: "lunch", day: 100 }) } });
  assert.equal(sw.shown[0].actions[0].action, "take");
  const notification = { close() {}, data: sw.shown[0].data };
  await sw.fire("notificationclick", { action: "take", notification });
  await sw.fire("notificationclick", { action: "", notification });
  assert.deepEqual(sw.opened, ["./?take=lunch&day=100", "./"]); // tapping the body only opens the app

  const msgs = [];
  const sw2 = loadSw([{ url: "https://x/", postMessage: (m) => msgs.push(m), focus: async () => {} }]);
  await sw2.fire("notificationclick", { action: "take", notification });
  assert.equal(msgs[0].take.meal, "lunch");
  assert.deepEqual(sw2.opened, []);

  await sw.fire("push", { data: { json: () => ({ title: "low", tab: "low", url: "./?tab=low" }) } });
  assert.equal(sw.shown[1].actions.length, 0);
});
