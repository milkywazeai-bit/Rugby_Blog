import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanVital, fmtVital, latestOf, changeOver, bpLevel, seriesOf } from "../src/health/vitals.js";
import { cleanCheckin, filledParts, averages } from "../src/health/checkin.js";
import { lineChart } from "../src/health/chart.js";

test("cleanVital validates ranges and blood pressure pairs", () => {
  assert.deepEqual(cleanVital({ type: "weight", v1: "72.36", at: 5 }), { type: "weight", v1: 72.4, at: 5 });
  assert.equal(cleanVital({ type: "weight", v1: "0" }), null);
  assert.equal(cleanVital({ type: "nope", v1: 1 }), null);
  assert.deepEqual(cleanVital({ type: "bp", v1: "121", v2: "79", at: 1 }), { type: "bp", v1: 121, v2: 79, at: 1 });
  assert.equal(cleanVital({ type: "bp", v1: "80", v2: "120" }), null); // swapped
  assert.equal(fmtVital({ type: "bp", v1: 121, v2: 79 }), "121/79 mmHg");
  assert.equal(fmtVital({ type: "weight", v1: 72.4 }), "72.4 kg");
});

test("latest, series and change", () => {
  const D = 86400000, now = 100 * D;
  const recs = [{ type: "weight", v1: 75, at: now - 20 * D }, { type: "weight", v1: 74, at: now - 6 * D }, { type: "weight", v1: 73.2, at: now - D }, { type: "hr", v1: 60, at: now }];
  assert.equal(latestOf(recs, "weight").v1, 73.2);
  assert.equal(seriesOf(recs, "weight").length, 3);
  assert.equal(changeOver(recs, "weight", 7, now), -0.8);
  assert.equal(changeOver(recs, "weight", 30, now), -1.8);
  assert.equal(changeOver(recs, "hr", 7, now), null);
  assert.equal(bpLevel(118, 76), "정상");
  assert.equal(bpLevel(135, 85), "약간 높음");
  assert.equal(bpLevel(150, 95), "높음");
});

test("check-in cleaning and summaries", () => {
  const c = cleanCheckin({ condition: "4", mood: "good", sleepH: "7.3", water: "6", bowel: "good", symptoms: ["두통", "두통", "가짜"], note: "x" }, 10);
  assert.deepEqual(c, { day: 10, condition: 4, mood: "good", sleepH: 7.5, water: 6, bowel: "good", symptoms: ["두통"], note: "x" });
  assert.equal(filledParts(c), 5);
  assert.equal(filledParts({ condition: 3 }), 1);
  assert.deepEqual(averages([{ condition: 4, sleepH: 7 }, { condition: 2 }]), { condition: 3, sleepH: 7, water: null, days: 2 });
});

test("lineChart draws a path, the goal and the last value", () => {
  const svg = lineChart([{ x: 1, y: 70 }, { x: 2, y: 71.5 }], { goal: 68, unit: "kg" });
  assert.match(svg, /<path class="chart-line" d="M/);
  assert.match(svg, /chart-goal/);
  assert.match(svg, /71\.5 kg/);
  assert.equal(lineChart([]), "");
  assert.match(lineChart([{ x: 1, y: 120, y2: 80 }]), /120\/80/);
});
