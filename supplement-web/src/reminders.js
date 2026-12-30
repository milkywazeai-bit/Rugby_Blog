// Meal reminders sent by the server (Cloud Functions) while the app is closed.
// Pure functions shared by the function and the tests.
import { dayEntries, mealTimes, daysLeft, MEALS } from "./schedule.js";

// Local calendar day (same epoch-day numbering as the app) and minutes after
// midnight for `date` in `timeZone`.
export function localParts(date, timeZone) {
  let tz = timeZone;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { tz = "Asia/Seoul"; }
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz || "Asia/Seoul", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23"
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const day = Math.floor(Date.UTC(+parts.year, +parts.month - 1, +parts.day) / 86400000);
  return { day, minutes: (+parts.hour % 24) * 60 + +parts.minute };
}

// The meal whose time has just come: from its time to `windowMin` minutes later.
// The window is wider than the schedule interval so a late run still catches it;
// the sent-log keeps it to one reminder per meal per day.
export function dueMeals(times, minutes, windowMin = 20) {
  return MEALS.filter((m) => minutes >= times[m.key] && minutes < times[m.key] + windowMin).map((m) => m.key);
}

// What to say for one person and one meal, or null when nothing is left to take.
// logged: Set of entry keys that already have a log today (taken or skipped).
export function mealReminder({ cycle, extras, settings, day, meal, logged, nameOf }) {
  const times = mealTimes(settings);
  const pending = dayEntries({ cycle, extras, day, times })
    .filter((e) => e.meal === meal && !logged.has(e.key));
  if (!pending.length) return null;
  const label = MEALS.find((m) => m.key === meal).label;
  const names = [...new Set(pending.map(nameOf))];
  const body = names.length > 3 ? `${names.slice(0, 3).join(", ")} 외 ${names.length - 3}개` : names.join(", ");
  return { title: `${label} 영양제 드실 시간이에요`, body, tag: `meal-${meal}`, count: pending.length };
}


// 다시 알림: minutes after the first reminder, or 0 when it is off.
export const AGAIN_CHOICES = [0, 30, 60];
export function againMinutes(settings) {
  const n = settings && settings.remindAgain;
  return AGAIN_CHOICES.includes(n) ? n : 0;
}

// Reminders whose moment has come: round 1 at the meal time, round 2 (if on) later.
export function dueReminders(settings, minutes, windowMin = 20) {
  const times = mealTimes(settings);
  const again = againMinutes(settings);
  const out = dueMeals(times, minutes, windowMin).map((meal) => ({ meal, round: 1 }));
  if (again) out.push(...dueMeals(times, minutes - again, windowMin).map((meal) => ({ meal, round: 2 })));
  return out;
}
export function sentKey(day, { meal, round }) { return `${day}_${meal}${round > 1 ? "_" + round : ""}`; }

// 재고 알림: products this person takes that run out in fewer than `below` days.
// lowSent: {productId: day it was last told}. Told again only after a week.
export function lowStock({ mine, use, counts, lowSent = {}, day, below = 10, repeatDays = 7 }) {
  return Object.keys(mine).filter((pid) => typeof counts[pid] === "number" && use[pid] > 0)
    .map((pid) => ({ pid, days: daysLeft(Math.max(0, counts[pid]), use[pid]) }))
    .filter((r) => r.days < below && !(typeof lowSent[r.pid] === "number" && Math.abs(day - lowSent[r.pid]) < repeatDays))
    .sort((a, b) => a.days - b.days);
}
export function lowStockMessage(rows, nameOf, promo = null) {
  const first = rows.slice(0, 3).map((r) => `${nameOf(r.pid)} ${r.days > 0 ? r.days + "일 치" : "다 떨어짐"}`).join(", ");
  return { title: "영양제가 곧 떨어져요", body: first + (rows.length > 3 ? ` 외 ${rows.length - 3}개` : "") + (promo ? ` · 지금 할인 코드(${promo.code}, 제품별 최대 ${promo.percent}%)가 있어요` : " · 눌러서 아이허브에서 주문하기"), tag: "low-stock" };
}
