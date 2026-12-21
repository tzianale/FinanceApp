/** Pure helpers for the price chart (no DOM), loaded before chart.js. */

const INTRADAY = new Set(["1D", "1W", "1M"]);

/** "Nice" axis values between min and max, e.g. 228, 230, 232. */
function niceTicks(min, max, count = 5) {
  if (!(max > min)) return [min];
  const raw = (max - min) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw);
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) {
    ticks.push(Number(v.toFixed(10)));
  }
  return ticks;
}

/** Axis label for a bar time, depending on the range shown. */
function axisLabel(ms, range) {
  const d = new Date(ms);
  if (range === "1D") return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (range === "1W") return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
  if (range === "1M") return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (range === "5Y") return String(d.getFullYear());
  // 6M and 1Y: month names, with the year where a new one starts.
  return d.getMonth() === 0 ? String(d.getFullYear()) : d.toLocaleDateString(undefined, { month: "short" });
}

/** Full time for the crosshair tooltip. */
function pointLabel(ms, range) {
  const d = new Date(ms);
  return INTRADAY.has(range)
    ? d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
