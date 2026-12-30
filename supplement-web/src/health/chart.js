// Small dependency-free SVG line chart. Returns an SVG string.
// points: [{x: number (ms or day), y: number, y2?: number}] oldest first.
export function lineChart(points, { width = 320, height = 120, pad = 18, goal = null, unit = "" } = {}) {
  if (!points.length) return "";
  const ys = points.flatMap((p) => (p.y2 !== undefined ? [p.y, p.y2] : [p.y]));
  if (goal !== null) ys.push(goal);
  let lo = Math.min(...ys), hi = Math.max(...ys);
  if (hi - lo < 1) { lo -= 1; hi += 1; }
  const span = hi - lo;
  lo -= span * 0.1; hi += span * 0.1;
  const x0 = points[0].x, x1 = points[points.length - 1].x;
  const sx = (x) => (x1 === x0 ? width / 2 : pad + ((x - x0) / (x1 - x0)) * (width - pad * 2));
  const sy = (y) => height - pad - ((y - lo) / (hi - lo)) * (height - pad * 2);
  const path = (key) => points.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)} ${sy(p[key]).toFixed(1)}`).join(" ");
  const dots = (key) => points.map((p) => `<circle cx="${sx(p.x).toFixed(1)}" cy="${sy(p[key]).toFixed(1)}" r="3"/>`).join("");
  const last = points[points.length - 1];
  const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  const two = points.some((p) => p.y2 !== undefined);
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="추이 그래프">
    ${goal !== null ? `<line class="chart-goal" x1="${pad}" x2="${width - pad}" y1="${sy(goal).toFixed(1)}" y2="${sy(goal).toFixed(1)}"/>` : ""}
    <path class="chart-line" d="${path("y")}"/><g class="chart-dots">${dots("y")}</g>
    ${two ? `<path class="chart-line second" d="${path("y2")}"/><g class="chart-dots second">${dots("y2")}</g>` : ""}
    <text class="chart-label" x="${width - pad}" y="12" text-anchor="end">${fmt(last.y)}${two ? "/" + fmt(last.y2) : ""}${unit ? " " + unit : ""}</text>
  </svg>`;
}
