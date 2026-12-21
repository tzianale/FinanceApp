/**
 * Portfolio page: the account's value over time (one line, crosshair and
 * arrow keys to read days) and the allocation bar lists.
 */

const SVG = "http://www.w3.org/2000/svg";
const ACCOUNT_RANGES = { "1M": 31, "6M": 183, "1Y": 366, All: null };
const ACCOUNT_AXIS = { "1M": "1M", "6M": "6M", "1Y": "1Y", All: "5Y" };
const chartPad = { top: 12, right: 72, bottom: 26, left: 4 };
const fmtMoney = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDay = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });

function svgNode(tag, attrs = {}) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

const dayTime = (day) => new Date(`${day}T12:00:00`).getTime();

const accountChart = {
  els: {
    section: document.getElementById("history-section"),
    ranges: document.getElementById("history-ranges"),
    change: document.getElementById("history-change"),
    svg: document.getElementById("history-chart"),
    tip: document.getElementById("history-tip"),
    message: document.getElementById("history-message"),
  },
  range: "6M",
  history: null,
  points: [],
  geometry: null,
  active: null,
};

function visibleEntries() {
  const { history, range } = accountChart;
  const entries = history?.entries ?? [];
  const days = ACCOUNT_RANGES[range];
  if (days === null || !entries.length) return entries;
  const from = dayTime(entries.at(-1).day) - days * 86_400_000;
  return entries.filter((e) => dayTime(e.day) >= from);
}

function drawAccountChart() {
  const { els } = accountChart;
  const entries = visibleEntries();
  const currency = accountChart.history?.currency ?? "";
  els.svg.replaceChildren();
  accountChart.geometry = null;
  hideAccountPoint();
  for (const b of els.ranges.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.range === accountChart.range));

  if (entries.length < 2) {
    els.message.textContent = "The app records your account value once a day while it runs. The chart fills in from today.";
    els.message.classList.remove("hidden");
    els.change.textContent = "";
    els.svg.setAttribute("aria-label", "Account value: not enough days recorded yet");
    return;
  }
  els.message.classList.add("hidden");

  const width = els.svg.clientWidth || 800;
  const height = els.svg.clientHeight || 224;
  els.svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const plotW = width - chartPad.left - chartPad.right;
  const plotH = height - chartPad.top - chartPad.bottom;
  let low = Math.min(...entries.map((e) => e.value));
  let high = Math.max(...entries.map((e) => e.value));
  const pad = (high - low || high * 0.01) * 0.1;
  low -= pad;
  high += pad;
  const t0 = dayTime(entries[0].day);
  const t1 = dayTime(entries.at(-1).day);
  const x = (t) => chartPad.left + ((t - t0) / (t1 - t0 || 1)) * plotW;
  const y = (v) => chartPad.top + (1 - (v - low) / (high - low)) * plotH;

  for (const tick of niceTicks(low, high, 4)) {
    els.svg.append(svgNode("line", { x1: chartPad.left, x2: chartPad.left + plotW, y1: y(tick), y2: y(tick), stroke: "#E6EAE6" }));
    const label = svgNode("text", { x: width - chartPad.right + 8, y: y(tick) + 4, class: "chart-label" });
    label.textContent = fmtMoney.format(tick);
    els.svg.append(label);
  }
  const axis = ACCOUNT_AXIS[accountChart.range];
  for (const [t, anchor] of [[t0, "start"], [t1, "end"]]) {
    const label = svgNode("text", { x: x(t), y: height - 6, class: "chart-label", "text-anchor": anchor });
    label.textContent = axisLabel(t, axis);
    els.svg.append(label);
  }

  accountChart.points = entries.map((e) => ({ x: x(dayTime(e.day)), y: y(e.value), e }));
  const line = accountChart.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" L");
  const bottom = chartPad.top + plotH;
  els.svg.append(
    svgNode("path", { d: `M${accountChart.points[0].x},${bottom} L${line} L${accountChart.points.at(-1).x},${bottom} Z`, fill: "#18392B", "fill-opacity": 0.08 }),
    svgNode("path", { d: `M${line}`, fill: "none", stroke: "#18392B", "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" })
  );
  const crosshair = svgNode("line", { y1: chartPad.top, y2: bottom, stroke: "#15201B", visibility: "hidden" });
  const dot = svgNode("circle", { r: 4.5, fill: "#18392B", stroke: "#FFFFFF", "stroke-width": 2, visibility: "hidden" });
  els.svg.append(crosshair, dot);
  accountChart.geometry = { crosshair, dot };

  const first = entries[0].value;
  const last = entries.at(-1).value;
  const diff = last - first;
  const pct = first ? (diff / first) * 100 : 0;
  els.change.textContent = `${diff >= 0 ? "+" : ""}${pct.toFixed(2)}% · ${diff >= 0 ? "+" : ""}${fmtMoney.format(diff)} ${currency} since ${fmtDay.format(dayTime(entries[0].day))}`;
  els.change.className = `font-display text-sm font-semibold tabular-nums ${diff >= 0 ? "text-emerald-700" : "text-red-700"}`;
  els.svg.setAttribute(
    "aria-label",
    `Account value from ${fmtMoney.format(first)} to ${fmtMoney.format(last)} ${currency}, ${pct >= 0 ? "up" : "down"} ${Math.abs(pct).toFixed(2)}%. Use the arrow keys to read days.`
  );
}

function showAccountPoint(index) {
  const { points, geometry, els } = accountChart;
  if (!geometry || !points.length) return;
  const i = Math.max(0, Math.min(points.length - 1, index));
  accountChart.active = i;
  const p = points[i];
  for (const [k, v] of [["x1", p.x], ["x2", p.x]]) geometry.crosshair.setAttribute(k, v);
  geometry.crosshair.setAttribute("visibility", "visible");
  geometry.dot.setAttribute("cx", p.x);
  geometry.dot.setAttribute("cy", p.y);
  geometry.dot.setAttribute("visibility", "visible");
  els.tip.textContent = `${fmtMoney.format(p.e.value)} ${accountChart.history.currency ?? ""} · ${fmtDay.format(dayTime(p.e.day))}`;
  els.tip.classList.remove("hidden");
  const scale = els.svg.clientWidth / (els.svg.viewBox.baseVal.width || els.svg.clientWidth);
  const tipW = els.tip.offsetWidth;
  els.tip.style.left = `${Math.min(Math.max(p.x * scale - tipW / 2, 0), els.svg.clientWidth - tipW)}px`;
}

function hideAccountPoint() {
  const { geometry, els } = accountChart;
  accountChart.active = null;
  els.tip.classList.add("hidden");
  if (!geometry) return;
  geometry.crosshair.setAttribute("visibility", "hidden");
  geometry.dot.setAttribute("visibility", "hidden");
}

/** Called with each portfolio update; redraws only when the data changed. */
function renderAccountHistory(history, demo = false) {
  if (demo) document.getElementById("history-note").textContent = "Demo data: this history is made up.";
  const show = Boolean(history?.currency || history?.entries?.length);
  accountChart.els.section.classList.toggle("hidden", !show);
  if (!show) return;
  const before = JSON.stringify(accountChart.history);
  accountChart.history = history;
  if (JSON.stringify(history) !== before) drawAccountChart();
}

accountChart.els.ranges.addEventListener("click", (event) => {
  const range = event.target.closest("button")?.dataset.range;
  if (!range || range === accountChart.range) return;
  accountChart.range = range;
  drawAccountChart();
});
accountChart.els.svg.addEventListener("pointermove", (event) => {
  const { points } = accountChart;
  if (!points.length) return;
  const rect = accountChart.els.svg.getBoundingClientRect();
  const scale = (accountChart.els.svg.viewBox.baseVal.width || rect.width) / rect.width;
  const px = (event.clientX - rect.left) * scale;
  let best = 0;
  points.forEach((p, i) => {
    if (Math.abs(p.x - px) < Math.abs(points[best].x - px)) best = i;
  });
  showAccountPoint(best);
});
accountChart.els.svg.addEventListener("pointerleave", hideAccountPoint);
accountChart.els.svg.addEventListener("blur", hideAccountPoint);
accountChart.els.svg.addEventListener("keydown", (event) => {
  const n = accountChart.points.length;
  if (!n) return;
  const moves = { ArrowLeft: -1, ArrowRight: 1, Home: -n, End: n };
  if (!(event.key in moves)) return;
  event.preventDefault();
  const from = accountChart.active ?? (moves[event.key] > 0 ? -1 : n);
  showAccountPoint(from + moves[event.key]);
});
window.addEventListener("resize", () => accountChart.history && drawAccountChart());

/** One bar list: label, share and a bar per row; the value sits in the row's tooltip and text. */
function allocationList(title, rows, currency) {
  const panel = document.createElement("div");
  panel.className = "panel";
  const h = document.createElement("h3");
  h.className = "panel-title";
  h.textContent = title;
  const list = document.createElement("ul");
  list.className = "flex flex-col gap-3";
  for (const row of rows) {
    const li = document.createElement("li");
    li.title = `${row.label}: ${fmtMoney.format(row.value)} ${currency}`;
    const top = document.createElement("div");
    top.className = "flex items-baseline justify-between gap-3";
    const label = document.createElement("span");
    label.className = "min-w-0 truncate font-display text-[15px] font-semibold text-granite-900";
    label.textContent = row.label;
    const share = document.createElement("span");
    share.className = "font-display text-sm font-semibold tabular-nums text-granite-700";
    share.textContent = `${row.share.toFixed(1)}%`;
    top.append(label, share);
    const bar = document.createElement("div");
    bar.className = "mt-1 h-2 rounded-r-[4px] bg-fir-600";
    bar.style.width = `${Math.max(row.share, 0.5)}%`;
    bar.setAttribute("aria-hidden", "true");
    const value = document.createElement("span");
    value.className = "sr-only";
    value.textContent = `, ${fmtMoney.format(row.value)} ${currency}`;
    li.append(top, bar, value);
    list.append(li);
  }
  panel.append(h, list);
  return panel;
}

function renderAllocation(alloc) {
  const section = document.getElementById("allocation-section");
  section.classList.toggle("hidden", !alloc);
  if (!alloc) return;
  document.getElementById("allocation-note").textContent =
    `Share of position value, ${fmtMoney.format(alloc.total)} ${alloc.currency} in all. Short positions count by size.`;
  const lists = [
    ["Largest positions", alloc.holdings],
    ["By currency", alloc.byCurrency],
    ["By industry", alloc.byIndustry],
    ["By type", alloc.byType],
  ].filter(([, rows]) => rows?.length);
  const grid = document.getElementById("allocation");
  grid.className = `grid gap-4 sm:grid-cols-2 ${lists.length >= 4 ? "xl:grid-cols-4" : "lg:grid-cols-3"}`;
  grid.replaceChildren(...lists.map(([title, rows]) => allocationList(title, rows, alloc.currency)));
}
