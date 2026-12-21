// DayTrader page: set the mandate, start and stop, and watch every decision.

const $ = (id) => document.getElementById(id);
const els = {
  status: $("status"), state: $("dt-state"), setup: $("dt-setup"), form: $("dt-form"), symbols: $("dt-symbols"),
  brain: $("dt-brain"), interval: $("dt-interval"), urlRow: $("dt-url-row"), url: $("dt-url"),
  position: $("dt-position"), trades: $("dt-trades"), loss: $("dt-loss"), flatten: $("dt-flatten"),
  cost: $("dt-cost"), start: $("dt-start"), error: $("dt-error"), run: $("dt-run"), stop: $("dt-stop"),
  stopKeep: $("dt-stop-keep"), now: $("dt-now"), figures: $("dt-figures"), stocks: $("dt-stocks"),
  review: $("dt-review"), reviewText: $("dt-review-text"), log: $("dt-log"), logEmpty: $("dt-log-empty"),
};

const fmt2 = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (v) => `${v > 0 ? "+" : ""}${fmt2.format(v)}`;
const tone = (v) => (v > 0 ? "text-emerald-700" : v < 0 ? "text-red-700" : "text-granite-800");
const time = (t) => new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Rough cost per stock per day: one call per decision, about 3k tokens in and 300 out.
const PRICES = { "claude-opus-5-5": [4, 20], "claude-sonnet-5-5": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };
let model = "claude-opus-5-5";
const MODEL_NAMES = { "claude-opus-5-5": "Claude Opus 5.5", "claude-sonnet-5-5": "Claude Sonnet 5.5", "claude-haiku-5-5": "Claude Haiku 5.5" };
let state = null;
let stockList = [];
let selected = new Set();

const pressed = (group) => group.querySelector('[aria-pressed="true"]').dataset;
for (const group of [els.brain, els.interval]) {
  group.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    for (const b of group.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === button));
    paintSetupExtras();
  });
}

function paintSetupExtras() {
  const brain = pressed(els.brain).brain;
  els.urlRow.classList.toggle("hidden", brain !== "http");
  els.urlRow.classList.toggle("flex", brain === "http");
  if (brain === "claude") {
    const minutes = Number(pressed(els.interval).interval);
    const calls = Math.round((6.5 * 60) / minutes) * Math.max(1, selected.size);
    const [inp, out] = PRICES[model] ?? PRICES["claude-opus-5-5"];
    const cost = (calls * (3000 * inp + 300 * out)) / 1e6;
    els.cost.textContent = `About ${calls} Claude calls a day with ${MODEL_NAMES[model] ?? model}, roughly ${cost < 1 ? cost.toFixed(2) : cost.toFixed(0)} USD in API usage. The model is set in Settings.`;
  } else {
    els.cost.textContent = brain === "rules" ? "Simple trend rules, no API costs. Useful to compare Claude and your model against." : "";
  }
}

async function addSymbol() {
  const symbol = $("dt-add").value.trim().toUpperCase();
  if (!symbol) return;
  $("dt-add-error").textContent = "";
  const result = await window.api.addStock(symbol);
  if (!result.ok) {
    $("dt-add-error").textContent = result.error;
    return;
  }
  $("dt-add").value = "";
  stockList = (await window.api.getState()).stocks;
  const added = stockList.find((s) => s.symbol === symbol || s.symbol.endsWith(`:${symbol}`))?.symbol ?? symbol;
  if (selected.size < 5) selected.add(added);
  paintSymbols();
  paintSetupExtras();
}
$("dt-add-btn").addEventListener("click", addSymbol);
$("dt-add").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    addSymbol();
  }
});

function paintSymbols() {
  $("dt-symbols-empty").classList.toggle("hidden", stockList.length > 0);
  els.symbols.replaceChildren(
    ...stockList.map((s) => {
      const b = el("button", "pill border px-3 py-1.5 text-sm", s.symbol);
      b.type = "button";
      const on = selected.has(s.symbol);
      b.setAttribute("aria-pressed", String(on));
      b.className = `rounded-[3px] border px-3 py-1.5 font-display text-sm font-semibold ${on ? "border-granite-900 bg-granite-900 text-white" : "border-granite-300 bg-white text-granite-800 hover:border-granite-500"}`;
      b.addEventListener("click", () => {
        if (selected.has(s.symbol)) selected.delete(s.symbol);
        else if (selected.size < 5) selected.add(s.symbol);
        paintSymbols();
        paintSetupExtras();
      });
      return b;
    })
  );
}

function fillForm(m) {
  selected = new Set(m.symbols.filter((s) => stockList.some((x) => x.symbol === s)));
  for (const b of els.brain.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.brain === m.brain));
  for (const b of els.interval.querySelectorAll("button")) b.setAttribute("aria-pressed", String(Number(b.dataset.interval) === m.intervalMin));
  els.url.value = m.url || "";
  els.position.value = m.maxPositionValue;
  els.trades.value = m.maxTradesPerDay;
  els.loss.value = m.dailyLossStop;
  els.flatten.value = m.flattenMinutes;
  paintSymbols();
  paintSetupExtras();
}

function figure(label, value, cls = "") {
  const cell = el("div", "bg-white px-4 py-3");
  cell.append(el("p", "figure-label", label), el("p", `figure mt-1 ${cls}`, value));
  return cell;
}

function paintState() {
  const s = state;
  els.state.replaceChildren();
  const lamp = el("span", `lamp ${s.running ? "lamp-live" : "lamp-off"}`);
  lamp.setAttribute("aria-hidden", "true");
  const next = s.running && s.nextAt ? ` · next in ${Math.max(0, Math.round((s.nextAt - Date.now()) / 60_000))} min` : "";
  els.state.append(lamp, s.running ? `Running · ${s.brain?.name ?? ""}${next}` : "Stopped");

  els.setup.classList.toggle("hidden", s.running);
  els.run.classList.toggle("hidden", !s.running);
  for (const e of document.querySelectorAll(".dt-base")) e.textContent = s.baseCurrency ?? "base currency";

  if (s.running) {
    const m = s.mandate;
    els.figures.replaceChildren(
      figure("Today", `${signed(s.pnlBase)} ${s.baseCurrency ?? ""}`, tone(s.pnlBase)),
      figure("Loss stop", `−${fmt2.format(m.dailyLossStop)} ${s.baseCurrency ?? ""}`),
      figure("Orders", `${s.tradesToday} of ${m.maxTradesPerDay}`),
      figure("Every", `${m.intervalMin} min`)
    );
    els.stocks.replaceChildren(
      ...s.stocks.map((x) => {
        const tr = el("tr");
        const pnl = x.realized + x.unrealized;
        const sym = el("td", "px-4 py-3 text-left font-display text-[17px] font-semibold text-granite-900", x.symbol);
        if (x.pending) sym.append(el("span", "ml-2 pill border border-granite-300 bg-white text-granite-700", "Order working"));
        const last = !x.last ? "–" : x.last.kind === "hold" ? `Hold · ${x.last.reason}` : x.last.outcome;
        tr.append(
          sym,
          el("td", "px-4 py-3", x.price ? fmt2.format(x.price) : "–"),
          el("td", "px-4 py-3", String(x.shares)),
          el("td", "px-4 py-3", x.avgCost ? fmt2.format(x.avgCost) : "–"),
          el("td", `whitespace-nowrap px-4 py-3 font-semibold ${tone(pnl)}`, `${signed(pnl)} ${x.currency ?? ""}`),
          el("td", "max-w-xs truncate px-4 py-3 text-left text-sm text-granite-700", last)
        );
        tr.lastChild.title = x.last?.reason || last;
        return tr;
      })
    );
  }

  els.review.classList.toggle("hidden", s.running || !s.review);
  if (!s.running && s.review) {
    const r = s.review;
    els.reviewText.textContent = `${r.brain ?? "The DayTrader"} sent ${r.orders} order${r.orders === 1 ? "" : "s"} (${r.fills} fill${r.fills === 1 ? "" : "s"}) from ${r.decisions} decisions; ${r.blocked} ${r.blocked === 1 ? "was" : "were"} blocked by the limits. Result ${signed(r.pnlBase)} ${r.baseCurrency ?? ""}. ${r.reason ?? ""}`;
  }

  const KIND = { sent: "text-granite-900 font-semibold", fill: "text-emerald-700 font-semibold", blocked: "text-amber-800", error: "text-red-700", hold: "text-granite-600", info: "text-granite-600" };
  els.logEmpty.classList.toggle("hidden", s.log.length > 0);
  els.log.parentElement.parentElement.classList.toggle("hidden", s.log.length === 0);
  els.log.replaceChildren(
    ...s.log.map((e) => {
      const tr = el("tr");
      const decision = e.action ? `${e.action.toUpperCase()}${e.quantity ? ` ${e.quantity}` : ""}${e.limitPrice ? ` @ ${fmt2.format(e.limitPrice)}` : ""}` : "";
      tr.append(
        el("td", "whitespace-nowrap tabular-nums text-granite-600", time(e.at)),
        el("td", "font-semibold", e.symbol ?? ""),
        el("td", "whitespace-nowrap tabular-nums", decision),
        el("td", KIND[e.kind] ?? "", e.outcome),
        el("td", "max-w-md text-granite-700", e.reason || "")
      );
      return tr;
    })
  );
}

els.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  els.error.textContent = "";
  els.start.disabled = true;
  els.start.textContent = "Starting…";
  const result = await window.api.daytrader.start({
    symbols: [...selected],
    brain: pressed(els.brain).brain,
    url: els.url.value.trim(),
    intervalMin: Number(pressed(els.interval).interval),
    maxPositionValue: Number(els.position.value),
    maxTradesPerDay: Number(els.trades.value),
    dailyLossStop: Number(els.loss.value),
    flattenMinutes: Number(els.flatten.value),
  });
  els.start.disabled = false;
  els.start.textContent = "Start trading";
  if (!result.ok) els.error.textContent = result.error;
});

els.stop.addEventListener("click", () => window.api.daytrader.stop(true));
els.stopKeep.addEventListener("click", () => window.api.daytrader.stop(false));
els.now.addEventListener("click", async () => {
  els.now.disabled = true;
  await window.api.daytrader.decideNow();
  els.now.disabled = false;
});

window.api.onStatus((s) => paintStatus(els.status, s));
window.api.onStockUpdate((stocks) => {
  const changed = stocks.map((s) => s.symbol).join() !== stockList.map((s) => s.symbol).join();
  stockList = stocks;
  if (changed) paintSymbols();
});
window.api.daytrader.onUpdate((s) => {
  state = s;
  paintState();
});
Promise.all([window.api.getState(), window.api.daytrader.get(), window.api.assistant.state()]).then(([app, dt, assistant]) => {
  paintStatus(els.status, app.status);
  stockList = app.stocks;
  model = assistant.model ?? model;
  state = dt;
  fillForm(dt.mandate);
  paintState();
});
setInterval(() => state?.running && paintState(), 30_000);
