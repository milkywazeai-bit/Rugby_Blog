// Body measurements: kinds, validation and simple trends. Pure, no Firebase.

export const VITALS = [
  { key: "weight", label: "체중", unit: "kg", min: 2, max: 400, step: 0.1 },
  { key: "bodyfat", label: "체지방률", unit: "%", min: 1, max: 80, step: 0.1 },
  { key: "bp", label: "혈압", unit: "mmHg", min: 40, max: 260, step: 1, pair: true },
  { key: "glucose", label: "혈당", unit: "mg/dL", min: 20, max: 600, step: 1 },
  { key: "hr", label: "심박수", unit: "bpm", min: 25, max: 250, step: 1 }
];
export const vitalByKey = (k) => VITALS.find((v) => v.key === k) || null;

// Returns a clean record or null when the input is not usable.
export function cleanVital({ type, v1, v2, at }) {
  const def = vitalByKey(type);
  if (!def) return null;
  const a = Number(v1);
  if (!Number.isFinite(a) || a < def.min || a > def.max) return null;
  const rec = { type, v1: Math.round(a * 10) / 10, at: Number(at) || Date.now() };
  if (def.pair) {
    const b = Number(v2);
    if (!Number.isFinite(b) || b < def.min / 2 || b > def.max || b >= a) return null;
    rec.v2 = Math.round(b);
    rec.v1 = Math.round(a);
  }
  return rec;
}

export function fmtVital(rec) {
  const def = vitalByKey(rec.type);
  if (!def) return "";
  const n = (x) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
  return (def.pair ? `${n(rec.v1)}/${n(rec.v2)}` : n(rec.v1)) + " " + def.unit;
}

// Records of one type, oldest first.
export function seriesOf(records, type) {
  return records.filter((r) => r.type === type).sort((a, b) => a.at - b.at);
}

export function latestOf(records, type) {
  const s = seriesOf(records, type);
  return s.length ? s[s.length - 1] : null;
}

// Change of the latest value against the first one inside the last `days` days.
export function changeOver(records, type, days, now = Date.now()) {
  const s = seriesOf(records, type).filter((r) => r.at >= now - days * 86400000);
  if (s.length < 2) return null;
  return Math.round((s[s.length - 1].v1 - s[0].v1) * 10) / 10;
}

// Blood pressure reading in plain words (common adult reference ranges).
export function bpLevel(sys, dia) {
  if (sys >= 140 || dia >= 90) return "높음";
  if (sys >= 130 || dia >= 80) return "약간 높음";
  if (sys >= 120) return "주의";
  if (sys < 90 || dia < 60) return "낮음";
  return "정상";
}
