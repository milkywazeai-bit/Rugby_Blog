// 히스토리 화면: 연속 기록, 복용률, 달력, 제품별 꾸준함. Pure functions (tested without a browser).
//
// logs: [{ day, key, status: "TAKEN"|"SKIPPED", productId, name, kind }]
// expectedFor(day): the entry keys scheduled that day (from the current schedule;
// days before it started just fall back to what was logged).

export function mealOfKey(key) {
  const m = /^(?:cy|base)-(morning|lunch|dinner)-/.exec(key) || /^ex-.+-(morning|lunch|dinner)$/.exec(key);
  return m ? m[1] : null;
}

// Per-day totals between `from` and `to` (inclusive). total = scheduled ∪ logged.
export function dayStats({ logs, expectedFor, from, to }) {
  const byDay = new Map();
  for (const l of logs) {
    if (l.day < from || l.day > to) continue;
    if (!byDay.has(l.day)) byDay.set(l.day, new Map());
    byDay.get(l.day).set(l.key, l.status);
  }
  const out = new Map();
  for (let d = from; d <= to; d++) {
    const logged = byDay.get(d) || new Map();
    const keys = new Set([...expectedFor(d), ...logged.keys()]);
    let taken = 0, skipped = 0;
    for (const k of keys) {
      const st = logged.get(k);
      if (st === "TAKEN") taken++;
      else if (st === "SKIPPED") skipped++;
    }
    const total = keys.size;
    out.set(d, { day: d, total, taken, skipped, rate: total ? taken / total : null });
  }
  return out;
}

// full: everything taken · part: some · none: nothing · empty: nothing scheduled / no data
export function dayLevel(st, { today, firstDay }) {
  if (!st || st.day < firstDay || st.day > today || !st.total) return "empty";
  if (st.taken >= st.total) return "full";
  if (st.taken > 0) return "part";
  return st.day === today ? "empty" : "none";
}

// Days in a row with everything taken, ending today (if done) or yesterday.
export function streak(stats, today, firstDay) {
  let n = 0;
  let d = today;
  const t = stats.get(today);
  if (!t || !t.total || t.taken < t.total) d = today - 1;
  for (; d >= firstDay; d--) {
    const s = stats.get(d);
    if (!s || !s.total) continue;           // nothing scheduled that day: doesn't break it
    if (s.taken < s.total) break;
    n++;
  }
  return n;
}

// Taken / scheduled over the last 7 finished days, and the 7 before that.
export function weekRates(stats, today, firstDay) {
  const sum = (from, to) => {
    let t = 0, all = 0;
    for (let d = Math.max(from, firstDay); d <= to; d++) {
      const s = stats.get(d);
      if (s) { t += s.taken; all += s.total; }
    }
    return all ? t / all : null;
  };
  return { rate: sum(today - 7, today - 1), prev: sum(today - 14, today - 8) };
}

// For one month: each product's days taken vs days it was scheduled.
export function productConsistency({ logs, expectedEntries, from, to }) {
  const rows = new Map();
  const row = (pid, name) => {
    if (!rows.has(pid)) rows.set(pid, { productId: pid, name: name || "", taken: new Set(), scheduled: new Set() });
    const r = rows.get(pid);
    if (!r.name && name) r.name = name;
    return r;
  };
  for (let d = from; d <= to; d++) {
    for (const e of expectedEntries(d)) if (e.productId) row(e.productId, e.name).scheduled.add(d);
  }
  for (const l of logs) {
    if (l.day < from || l.day > to || !l.productId) continue;
    const r = row(l.productId, l.name);
    r.scheduled.add(l.day);
    if (l.status === "TAKEN") r.taken.add(l.day);
  }
  return [...rows.values()]
    .map((r) => ({ productId: r.productId, name: r.name, taken: r.taken.size, days: r.scheduled.size, rate: r.scheduled.size ? r.taken.size / r.scheduled.size : 0 }))
    .filter((r) => r.days > 0)
    .sort((a, b) => b.rate - a.rate || b.days - a.days);
}

// The month grid (Monday first) for year/month (1-12): rows of epoch days or null.
export function monthGrid(year, month) {
  const first = Math.floor(Date.UTC(year, month - 1, 1) / 86400000);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const dow = new Date(first * 86400000).getUTCDay(); // 0 = Sunday
  const lead = (dow + 6) % 7;
  const cells = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => first + i)];
  while (cells.length % 7) cells.push(null);
  const rows = [];
  for (let i = 0; i < cells.length; i += 7) rows.push(cells.slice(i, i + 7));
  return { first, last: first + days - 1, rows };
}
