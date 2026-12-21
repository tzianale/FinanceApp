/**
 * Price chart dialog: history for one stock over a chosen range, drawn as SVG.
 * Hover or use the arrow keys on the chart to read single prices.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const CHART_RANGES = ["1D", "1W", "1M", "6M", "1Y", "5Y"];
const MARGIN = { top: 12, right: 64, bottom: 26, left: 4 };

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

const chartMoney = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const chart = {
  dialog: document.getElementById("chart-dialog"),
  title: document.getElementById("chart-title"),
  company: document.getElementById("chart-company"),
  price: document.getElementById("chart-price"),
  change: document.getElementById("chart-change"),
  ranges: document.getElementById("chart-ranges"),
  svg: document.getElementById("chart"),
  tip: document.getElementById("chart-tip"),
  message: document.getElementById("chart-message"),
  stats: document.getElementById("chart-stats"),
  quote: document.getElementById("chart-quote"),
  source: document.getElementById("chart-source"),
  close: document.getElementById("chart-close"),
  state: { symbol: null, range: "1D", bars: [], currency: null, active: null, request: 0, geometry: null },
};

/** Draws the bars into the SVG and remembers where each point is for the crosshair. */
function drawChart(bars, range) {
  const svg = chart.svg;
  const width = svg.clientWidth || 800;
  const height = svg.clientHeight || 288;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.replaceChildren();
  chart.state.geometry = null;
  if (bars.length < 2) return;

  const plotW = width - MARGIN.left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;
  let low = Math.min(...bars.map((b) => b.c));
  let high = Math.max(...bars.map((b) => b.c));
  const pad = (high - low || high * 0.01) * 0.08;
  low -= pad;
  high += pad;

  // Bars are spaced evenly by index, so nights and weekends don't leave gaps.
  const x = (i) => MARGIN.left + (i / (bars.length - 1)) * plotW;
  const y = (v) => MARGIN.top + (1 - (v - low) / (high - low)) * plotH;
  const rising = bars.at(-1).c >= bars[0].o;
  const color = rising ? "#11753F" : "#B8262A";

  // Price grid and labels on the right, as in most trading apps.
  for (const tick of niceTicks(low, high, 5)) {
    const ty = y(tick);
    svg.append(svgEl("line", { x1: MARGIN.left, x2: MARGIN.left + plotW, y1: ty, y2: ty, stroke: "#E6EAE6" }));
    const label = svgEl("text", { x: width - MARGIN.right + 8, y: ty + 4, class: "chart-label" });
    label.textContent = chartMoney.format(tick);
    svg.append(label);
  }

  // Time labels, spread evenly.
  const labelCount = Math.min(6, bars.length);
  let previousLabel = null;
  for (let k = 0; k < labelCount; k++) {
    const i = Math.round((k / (labelCount - 1 || 1)) * (bars.length - 1));
    const text = axisLabel(bars[i].t, range);
    if (text === previousLabel) continue; // e.g. two ticks in the same month
    previousLabel = text;
    const anchor = k === 0 ? "start" : k === labelCount - 1 ? "end" : "middle";
    const label = svgEl("text", { x: x(i), y: height - 6, class: "chart-label", "text-anchor": anchor });
    label.textContent = text;
    svg.append(label);
  }

  // Dashed line at the starting price, so gains and losses read at a glance.
  const startY = y(bars[0].o);
  svg.append(
    svgEl("line", {
      x1: MARGIN.left, x2: MARGIN.left + plotW, y1: startY, y2: startY,
      stroke: "#96A19A", "stroke-dasharray": "3 4",
    })
  );

  const points = bars.map((b, i) => `${x(i).toFixed(1)},${y(b.c).toFixed(1)}`);
  const bottom = MARGIN.top + plotH;
  svg.append(
    svgEl("path", {
      d: `M${x(0)},${bottom} L${points.join(" L")} L${x(bars.length - 1)},${bottom} Z`,
      fill: color, "fill-opacity": 0.09,
    }),
    svgEl("polyline", {
      points: points.join(" "), fill: "none", stroke: color, "stroke-width": 2,
      "stroke-linejoin": "round", "stroke-linecap": "round",
    })
  );
  drawPeaks(svg, bars, x, y, MARGIN.left + plotW);

  const crosshair = svgEl("line", { y1: MARGIN.top, y2: bottom, stroke: "#15201B", "stroke-width": 1, visibility: "hidden" });
  const dot = svgEl("circle", { r: 4, fill: color, stroke: "#fff", "stroke-width": 2, visibility: "hidden" });
  svg.append(crosshair, dot);
  chart.state.geometry = { x, y, plotW, crosshair, dot, count: bars.length };
}

/** Summit and valley markers: the range's highest and lowest close, labelled like peaks on a map. */
function drawPeaks(svg, bars, x, y, right) {
  let hi = 0;
  let lo = 0;
  bars.forEach((b, i) => {
    if (b.c > bars[hi].c) hi = i;
    if (b.c < bars[lo].c) lo = i;
  });
  if (hi === lo) return;
  for (const [i, up] of [[hi, true], [lo, false]]) {
    const px = x(i);
    const py = y(bars[i].c);
    // Summit: a triangle standing above the peak. Valley: one hanging below the low.
    const base = up ? py - 5 : py + 5;
    const apex = up ? base - 7 : base + 7;
    svg.append(svgEl("path", { d: `M${px - 5},${base} L${px},${apex} L${px + 5},${base} Z`, fill: "#26302B" }));
    // Keep the label inside the plot: flip it to the left near the right edge.
    const nearRight = px > right - 70;
    const label = svgEl("text", {
      x: nearRight ? px - 9 : px + 9,
      y: up ? base - 1 : apex,
      class: "chart-label chart-peak",
      "text-anchor": nearRight ? "end" : "start",
    });
    label.textContent = chartMoney.format(bars[i].c);
    svg.append(label);
  }
}

function showPoint(index) {
  const { bars, range, geometry } = chart.state;
  if (!geometry || !bars.length) return;
  const i = Math.max(0, Math.min(bars.length - 1, index));
  chart.state.active = i;
  const px = geometry.x(i);
  const py = geometry.y(bars[i].c);
  geometry.crosshair.setAttribute("x1", px);
  geometry.crosshair.setAttribute("x2", px);
  geometry.crosshair.setAttribute("visibility", "visible");
  geometry.dot.setAttribute("cx", px);
  geometry.dot.setAttribute("cy", py);
  geometry.dot.setAttribute("visibility", "visible");

  const currency = chart.state.currency ? ` ${chart.state.currency}` : "";
  chart.tip.textContent = `${chartMoney.format(bars[i].c)}${currency} · ${pointLabel(bars[i].t, range)}`;
  chart.tip.classList.remove("hidden");
  // Scale from viewBox to screen pixels, then keep the tooltip inside the chart.
  const scale = chart.svg.clientWidth / (chart.svg.viewBox.baseVal.width || chart.svg.clientWidth);
  const tipW = chart.tip.offsetWidth;
  const left = Math.min(Math.max(px * scale - tipW / 2, 0), chart.svg.clientWidth - tipW);
  chart.tip.style.left = `${left}px`;
  chart.tip.style.top = "0px";
}

function hidePoint() {
  const { geometry } = chart.state;
  chart.state.active = null;
  chart.tip.classList.add("hidden");
  if (!geometry) return;
  geometry.crosshair.setAttribute("visibility", "hidden");
  geometry.dot.setAttribute("visibility", "hidden");
}

function renderStats(bars) {
  const items = [];
  if (bars.length) {
    const first = bars[0].o;
    const last = bars.at(-1).c;
    const high = Math.max(...bars.map((b) => b.h));
    const low = Math.min(...bars.map((b) => b.l));
    const pct = ((last - first) / first) * 100;
    items.push(
      ["Change", `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`, pct >= 0 ? "text-emerald-700" : "text-red-700"],
      ["Open", chartMoney.format(first)],
      ["High", chartMoney.format(high)],
      ["Low", chartMoney.format(low)]
    );
  }
  chart.stats.replaceChildren(
    ...items.map(([term, value, tone]) => {
      const wrap = document.createElement("div");
      const dt = document.createElement("dt");
      dt.className = "figure-label";
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.className = `figure ${tone ?? ""}`;
      dd.textContent = value;
      wrap.append(dt, dd);
      return wrap;
    })
  );
}

function setMessage(text) {
  chart.message.textContent = text;
  chart.message.classList.toggle("hidden", !text);
}

function describe(bars, range) {
  if (bars.length < 2) return `${chart.state.symbol} chart, ${range}: no data`;
  const first = bars[0].o;
  const last = bars.at(-1).c;
  const pct = ((last - first) / first) * 100;
  return `${chart.state.symbol} price over ${range}: from ${chartMoney.format(first)} to ${chartMoney.format(last)}, ${pct >= 0 ? "up" : "down"} ${Math.abs(pct).toFixed(2)}%. Use left and right arrow keys to read prices.`;
}

async function loadRange(range) {
  const state = chart.state;
  state.range = range;
  state.bars = [];
  const request = ++state.request;
  for (const button of chart.ranges.children) {
    const on = button.dataset.range === range;
    button.setAttribute("aria-checked", String(on));
    button.tabIndex = on ? 0 : -1;
    button.className = on
      ? "rounded-[3px] bg-signal px-3.5 py-1 font-display text-sm font-semibold text-granite-900"
      : "rounded-[3px] px-3.5 py-1 font-display text-sm font-semibold text-granite-700 hover:bg-granite-100 hover:text-granite-900";
  }
  hidePoint();
  drawChart([], range);
  renderStats([]);
  setMessage("Loading chart…");
  chart.source.textContent = "";

  // Wait a moment so arrowing through ranges loads only the one you stop on;
  // IBKR limits how often history can be requested.
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (request !== state.request) return;
  const result = await window.api.getHistory(state.symbol, range);
  if (request !== state.request) return; // a newer range was picked meanwhile
  if (!result.ok) {
    setMessage(result.error);
    chart.svg.setAttribute("aria-label", result.error);
    return;
  }
  state.bars = result.bars;
  state.currency = result.currency;
  if (result.bars.length < 2) {
    setMessage("No trades in this range.");
  } else {
    setMessage("");
    drawChart(result.bars, range);
  }
  renderStats(result.bars);
  chart.svg.setAttribute("aria-label", describe(result.bars, range));
  const prices = result.currency ? `Prices in ${result.currency}. ` : "";
  chart.source.textContent = `${prices}Regular trading hours. Source: ${result.source}.`;
}

function quoteItem(term, value, extra) {
  const wrap = document.createElement("div");
  const dt = document.createElement("dt");
  dt.className = "figure-label";
  dt.textContent = term;
  const dd = document.createElement("dd");
  dd.className = "font-display text-lg font-semibold tabular-nums text-granite-900";
  dd.textContent = value;
  wrap.append(dt, dd);
  if (extra) wrap.append(extra);
  return wrap;
}

/**
 * The lift line: a cable from the valley station (low) to the summit station
 * (high), with the gondola hanging at today's price. Returns the drawing and a
 * plain-language caption for screen readers and everyone else.
 */
function liftLine(low, high, price) {
  const wrap = document.createElement("div");
  wrap.className = "mt-1.5";
  const W = 200;
  const H = 40;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "block h-auto w-full max-w-[14rem]", "aria-hidden": "true" });
  // Quadratic cable with a little sag, rising left to right.
  const p0 = [10, 28];
  const p1 = [W / 2, 27];
  const p2 = [W - 10, 9];
  const at = (t) => [0, 1].map((k) => (1 - t) ** 2 * p0[k] + 2 * (1 - t) * t * p1[k] + t ** 2 * p2[k]);
  const station = ([sx, sy]) =>
    svgEl("path", { d: `M${sx - 6},${sy + 9} V${sy + 2} L${sx},${sy - 2} L${sx + 6},${sy + 2} V${sy + 9} Z`, fill: "#18392B" });
  svg.append(
    svgEl("path", { d: `M${p0[0]},${p0[1]} Q${p1[0]},${p1[1]} ${p2[0]},${p2[1]}`, fill: "none", stroke: "#39433E", "stroke-width": 1.25 }),
    station(p0),
    station(p2)
  );
  let caption = "";
  if (price !== null && high > low) {
    const t = Math.min(1, Math.max(0, (price - low) / (high - low)));
    const [gx, gy] = at(0.04 + t * 0.92);
    svg.append(
      svgEl("line", { x1: gx, y1: gy, x2: gx, y2: gy + 4, stroke: "#15201B", "stroke-width": 1.25 }),
      svgEl("rect", { x: gx - 6, y: gy + 4, width: 12, height: 9, rx: 1.5, fill: "#F2C230", stroke: "#15201B", "stroke-width": 1.25 }),
      svgEl("line", { x1: gx - 3, y1: gy + 7.5, x2: gx + 3, y2: gy + 7.5, stroke: "#15201B", "stroke-width": 1 })
    );
    const pct = Math.round(t * 100);
    caption = pct >= 98 ? "Now at the top of the range." : pct <= 2 ? "Now at the bottom of the range." : `Now ${pct}% of the way up from the low.`;
  }
  wrap.append(svg);
  if (caption) {
    const note = document.createElement("p");
    note.className = "text-xs text-granite-600";
    note.textContent = caption;
    wrap.append(note);
  }
  return wrap;
}

/** Bid/ask, day and 52-week range and dividends from IBKR's quote. */
function renderQuote(stock) {
  const d = stock.details;
  const items = [];
  if (d) {
    const f = (v) => (Number.isFinite(v) ? chartMoney.format(v) : "–");
    if (d.bid || d.ask) items.push(quoteItem("Bid / Ask", `${f(d.bid)} / ${f(d.ask)}`));
    if (d.dayLow || d.dayHigh) {
      const lift = d.dayLow && d.dayHigh ? liftLine(d.dayLow, d.dayHigh, stock.price) : document.createElement("div");
      if (d.dayOpen) {
        const open = document.createElement("p");
        open.className = "text-xs text-granite-600";
        open.textContent = `Opened at ${f(d.dayOpen)}`;
        lift.append(open);
      }
      items.push(quoteItem("Day range", `${f(d.dayLow)} – ${f(d.dayHigh)}`, lift));
    }
    if (d.low52 && d.high52) {
      items.push(quoteItem("52-week range", `${f(d.low52)} – ${f(d.high52)}`, liftLine(d.low52, d.high52, stock.price)));
    }
    const div = d.dividends;
    if (div && (div.past12 || div.nextAmount)) {
      const yieldPct = div.past12 && stock.price ? ` (${((div.past12 / stock.price) * 100).toFixed(2)}% yield)` : "";
      const next = div.nextAmount && div.nextDate
        ? `Next ${f(div.nextAmount)} on ${new Date(div.nextDate).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`
        : null;
      const note = document.createElement("p");
      note.className = "text-xs text-granite-600";
      note.textContent = next ?? "";
      items.push(quoteItem("Dividends, last 12 months", `${f(div.past12)}${yieldPct}`, next ? note : null));
    }
  }
  chart.quote.replaceChildren(...items);
  chart.quote.classList.toggle("hidden", !items.length);
  chart.quote.classList.toggle("grid", items.length > 0);
}

function renderHeader(stock) {
  renderQuote(stock);
  chart.title.textContent = stock.symbol;
  const c = stock.details?.company;
  const about = [c?.name, c?.industry, c?.category && c.category !== c.industry ? c.category : null].filter(Boolean);
  chart.company.textContent = about.join(" · ");
  chart.company.classList.toggle("hidden", !about.length);
  chart.price.textContent =
    stock.price !== null ? `${chartMoney.format(stock.price)} ${stock.currency ?? ""}`.trim() : "No price yet";
  const change = stock.dayChange ?? stock.sessionChange;
  const label = stock.dayChange !== null ? "today" : "this session";
  chart.change.textContent = change !== null ? `${change >= 0 ? "+" : ""}${change.toFixed(2)}% ${label}` : "";
  chart.change.className = `font-display text-base font-semibold tabular-nums ${change >= 0 ? "text-emerald-700" : "text-red-700"}`;
}

/** Opens the chart for a stock from the watchlist. */
function openChart(stock) {
  chart.state.symbol = stock.symbol;
  renderHeader(stock);
  chart.dialog.showModal();
  loadRange(chart.state.range);
}

/**
 * Called on every watchlist update: keeps the header live, and on the 1D chart
 * extends the line with live prices.
 */
function chartOnStocks(stocks) {
  if (!chart.dialog.open) return;
  const stock = stocks.find((s) => s.symbol === chart.state.symbol);
  if (!stock) {
    chart.dialog.close();
    return;
  }
  renderHeader(stock);
  const { bars, range } = chart.state;
  // Only real-time trades extend the line; delayed or closing prices are from the past.
  if (range !== "1D" || bars.length < 2 || stock.price === null || stock.isClose || stock.delayed) return;
  const last = bars.at(-1);
  const now = stock.updatedAt ?? Date.now();
  if (now <= last.t) return;
  if (now - last.t < 5 * 60_000) {
    last.c = stock.price;
    last.h = Math.max(last.h, stock.price);
    last.l = Math.min(last.l, stock.price);
  } else {
    bars.push({ t: now, o: last.c, h: stock.price, l: stock.price, c: stock.price });
  }
  const active = chart.state.active;
  drawChart(bars, range);
  renderStats(bars);
  chart.svg.setAttribute("aria-label", describe(bars, range));
  if (active !== null) showPoint(active);
}

// Range buttons: a radio group, arrow keys move between them.
for (const range of CHART_RANGES) {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute("role", "radio");
  button.dataset.range = range;
  button.textContent = range;
  button.addEventListener("click", () => loadRange(range));
  chart.ranges.append(button);
}
chart.ranges.addEventListener("keydown", (event) => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  if (!step) return;
  event.preventDefault();
  const next = CHART_RANGES[(CHART_RANGES.indexOf(chart.state.range) + step + CHART_RANGES.length) % CHART_RANGES.length];
  loadRange(next);
  chart.ranges.querySelector(`[data-range="${next}"]`).focus();
});

chart.svg.addEventListener("pointermove", (event) => {
  const { geometry } = chart.state;
  if (!geometry) return;
  const rect = chart.svg.getBoundingClientRect();
  const scale = (chart.svg.viewBox.baseVal.width || rect.width) / rect.width;
  const px = (event.clientX - rect.left) * scale;
  showPoint(Math.round(((px - MARGIN.left) / geometry.plotW) * (geometry.count - 1)));
});
chart.svg.addEventListener("pointerleave", hidePoint);
chart.svg.addEventListener("blur", hidePoint);
chart.svg.addEventListener("keydown", (event) => {
  const { bars, active } = chart.state;
  if (!bars.length) return;
  const big = Math.max(1, Math.round(bars.length / 10));
  const moves = {
    ArrowLeft: (active ?? bars.length) - 1,
    ArrowRight: (active ?? -1) + 1,
    PageUp: (active ?? bars.length) - big,
    PageDown: (active ?? -1) + big,
    Home: 0,
    End: bars.length - 1,
  };
  if (!(event.key in moves)) return;
  event.preventDefault();
  showPoint(moves[event.key]);
});

chart.close.addEventListener("click", () => chart.dialog.close());
chart.dialog.addEventListener("close", () => {
  chart.state.request++;
  hidePoint();
  document.querySelector(`.stock-card[data-symbol="${CSS.escape(chart.state.symbol ?? "")}"] .symbol`)?.focus();
});
window.addEventListener("resize", () => {
  if (chart.dialog.open && chart.state.bars.length > 1) drawChart(chart.state.bars, chart.state.range);
});
