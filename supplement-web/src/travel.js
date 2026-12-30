// 여행 준비: how many of each product to pack for a trip, and whether the stock covers it.
// entriesFor(day) -> [{productId, itemId, amount, name}] scheduled that day.
export const MAX_TRIP_DAYS = 60;

export function packList({ start, end, today, entriesFor, pendingToday, counts }) {
  const rows = new Map();
  const keyOf = (e) => e.productId || "item:" + e.itemId;
  const row = (e) => {
    const k = keyOf(e);
    if (!rows.has(k)) rows.set(k, { key: k, productId: e.productId || null, name: e.name, need: 0, before: 0 });
    return rows.get(k);
  };
  for (let d = start; d <= end; d++) {
    // Leaving today: what was already taken this morning doesn't need packing.
    for (const e of d === today ? pendingToday : entriesFor(d)) row(e).need += e.amount;
  }
  // What gets taken at home until the trip starts comes out of the same bottles.
  for (let d = today; d < start; d++) {
    for (const e of d === today ? pendingToday : entriesFor(d)) if (rows.has(keyOf(e))) rows.get(keyOf(e)).before += e.amount;
  }
  return [...rows.values()].filter((r) => r.need > 0).map((r) => {
    const count = r.productId && typeof counts[r.productId] === "number" ? counts[r.productId] : null;
    const left = count === null ? null : Math.max(0, count - r.before);
    return { ...r, left, short: left === null ? 0 : Math.max(0, Math.ceil(r.need - left)) };
  }).sort((a, b) => (b.short > 0) - (a.short > 0));
}
