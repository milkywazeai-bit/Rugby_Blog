import { test } from "node:test";
import assert from "node:assert/strict";
import { mealOfKey, dayStats, dayLevel, streak, weekRates, productConsistency, monthGrid } from "../src/history.js";

const T = 20784; // 2026-11-27, Friday

test("mealOfKey reads the meal out of an entry key", () => {
  assert.equal(mealOfKey("cy-lunch-wish-14"), "lunch");
  assert.equal(mealOfKey("base-dinner-wish-02"), "dinner");
  assert.equal(mealOfKey("ex-abc-morning"), "morning");
  assert.equal(mealOfKey("ex-abc"), null);
});

// Two doses a day (a, b). Days T-3..T.
const expectedFor = (d) => (d >= T - 3 ? ["a", "b"] : []);
const L = (day, key, status = "TAKEN") => ({ day, key, status, productId: key.toUpperCase(), name: key });
const logs = [
  L(T - 3, "a"), L(T - 3, "b"),             // full
  L(T - 2, "a"), L(T - 2, "b", "SKIPPED"),  // part
  L(T - 1, "a"), L(T - 1, "b"),             // full
  L(T, "a")                                  // today, in progress
];

test("dayStats and dayLevel", () => {
  const s = dayStats({ logs, expectedFor, from: T - 4, to: T });
  assert.deepEqual([...s.values()].map((x) => [x.taken, x.total]), [[0, 0], [2, 2], [1, 2], [2, 2], [1, 2]]);
  const lv = (d) => dayLevel(s.get(d), { today: T, firstDay: T - 3 });
  assert.deepEqual([T - 4, T - 3, T - 2, T - 1, T].map(lv), ["empty", "full", "part", "full", "part"]);
  // a past day with nothing taken
  const s2 = dayStats({ logs: [], expectedFor, from: T - 1, to: T - 1 });
  assert.equal(dayLevel(s2.get(T - 1), { today: T, firstDay: T - 3 }), "none");
});

test("streak counts finished full days back from yesterday, today if already done", () => {
  const s = dayStats({ logs, expectedFor, from: T - 3, to: T });
  assert.equal(streak(s, T, T - 3), 1); // T-1 full, T-2 partial breaks it
  const done = dayStats({ logs: [...logs, L(T, "b")], expectedFor, from: T - 3, to: T });
  assert.equal(streak(done, T, T - 3), 2);
});

test("weekRates: last 7 finished days vs the 7 before", () => {
  const s = dayStats({ logs, expectedFor, from: T - 14, to: T });
  const w = weekRates(s, T, T - 3);
  assert.equal(w.rate, 5 / 6);
  assert.equal(w.prev, null);
});

test("productConsistency per product in a month", () => {
  const exp = (d) => (d >= T - 3 && d <= T - 1 ? [{ productId: "A", name: "a" }, { productId: "B", name: "b" }] : []);
  const rows = productConsistency({ logs, expectedEntries: exp, from: T - 3, to: T - 1 });
  assert.deepEqual(rows.map((r) => [r.productId, r.taken, r.days]), [["A", 3, 3], ["B", 2, 3]]);
});

test("monthGrid: November 2026 starts on a Sunday (Monday-first grid)", () => {
  const g = monthGrid(2026, 11);
  assert.equal(g.rows[0].filter((x) => x === null).length, 6);
  assert.equal(g.rows[0][6], g.first);
  assert.equal(g.last - g.first + 1, 30);
  assert.ok(g.rows.every((r) => r.length === 7));
});
