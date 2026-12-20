// Daily check-in (컨디션, 기분, 수면, 물, 배변, 증상). Pure, no Firebase.

export const MOODS = [
  { key: "great", emoji: "😄", label: "아주 좋음" },
  { key: "good", emoji: "🙂", label: "좋음" },
  { key: "soso", emoji: "😐", label: "보통" },
  { key: "low", emoji: "😔", label: "처짐" },
  { key: "bad", emoji: "😣", label: "힘듦" }
];
export const BOWELS = [
  { key: "good", label: "좋음" },
  { key: "hard", label: "딱딱함" },
  { key: "loose", label: "묽음" },
  { key: "none", label: "안 봄" }
];
export const SYMPTOMS = ["두통", "피로", "소화불량", "더부룩함", "속쓰림", "변비", "설사", "피부 트러블", "관절 불편", "생리통", "불면", "알레르기"];

export function cleanCheckin(c, day) {
  const out = { day };
  const cond = parseInt(c.condition, 10);
  if (cond >= 1 && cond <= 5) out.condition = cond;
  if (MOODS.some((m) => m.key === c.mood)) out.mood = c.mood;
  const sleep = Number(c.sleepH);
  if (Number.isFinite(sleep) && sleep >= 0 && sleep <= 24) out.sleepH = Math.round(sleep * 2) / 2;
  const water = parseInt(c.water, 10);
  if (water >= 0 && water <= 30) out.water = water;
  if (BOWELS.some((b) => b.key === c.bowel)) out.bowel = c.bowel;
  out.symptoms = Array.isArray(c.symptoms) ? [...new Set(c.symptoms.filter((s) => SYMPTOMS.includes(s)))] : [];
  out.note = String(c.note || "").slice(0, 200);
  return out;
}

// How much of today's check-in is filled in (0..5 parts).
export function filledParts(c) {
  if (!c) return 0;
  return ["condition", "mood", "sleepH", "water", "bowel"].filter((k) => c[k] !== undefined && c[k] !== null).length;
}

// Averages over check-ins (array), ignoring missing values.
export function averages(list) {
  const avg = (k) => {
    const v = list.map((c) => c[k]).filter((x) => typeof x === "number");
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
  };
  return { condition: avg("condition"), sleepH: avg("sleepH"), water: avg("water"), days: list.length };
}
