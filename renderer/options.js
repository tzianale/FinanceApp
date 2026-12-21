// Options page: a stock's chain for one expiry, calls left and puts right,
// with the stock's price drawn as a line between the strikes around it.

const els = {
  status: document.getElementById("status"),
  loaded: document.getElementById("loaded"),
  form: document.getElementById("pick"),
  symbol: document.getElementById("symbol"),
  watchlist: document.getElementById("watchlist"),
  expiry: document.getElementById("expiry"),
  load: document.getElementById("load"),
  message: document.getElementById("message"),
  messageTitle: document.getElementById("message-title"),
  messageText: document.getElementById("message-text"),
  section: document.getElementById("chain-section"),
  figures: document.getElementById("figures"),
  active: document.getElementById("active"),
  wrap: document.getElementById("chain-wrap"),
  caption: document.getElementById("chain-caption"),
  chain: document.getElementById("chain"),
};

const price2 = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat();
const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "–");
const num = (v, f = price2) => (Number.isFinite(v) && v > 0 ? f.format(v) : "–");
const strikeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const strikeText = (k) => strikeFormat.format(k);
// Rounds to two places without showing "-0.00".
const deltaText = (v) => (Math.abs(v) < 0.005 ? "0.00" : v.toFixed(2));

function expiryLabel(e) {
  const t = Date.UTC(Number(e.slice(0, 4)), Number(e.slice(4, 6)) - 1, Number(e.slice(6, 8)), 21);
  const days = Math.max(0, Math.ceil((t - Date.now()) / 86_400_000));
  const date = new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return `${date} · ${days === 0 ? "today" : days === 1 ? "1 day" : `${days} days`}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showMessage(title, text) {
  els.messageTitle.textContent = title;
  els.messageText.textContent = text;
  els.message.classList.remove("hidden");
  els.section.classList.add("hidden");
}

function figure(label, value, note) {
  const cell = el("div", "bg-white px-4 py-3");
  cell.append(el("p", "figure-label", label), el("p", "figure mt-1", value));
  if (note) cell.append(el("p", "mt-0.5 text-xs text-granite-600", note));
  return cell;
}

function renderFigures(chain) {
  const t = chain.totals ?? {};
  const callVol = t.callVolume ?? chain.summary.callVolume;
  const putVol = t.putVolume ?? chain.summary.putVolume;
  const ratio = callVol > 0 ? putVol / callVol : null;
  els.figures.replaceChildren(
    figure("Stock", `${price2.format(chain.price)} ${chain.currency}`),
    figure("Implied vol", pct(chain.impliedVolatility), "30-day, from options"),
    figure("Historical vol", pct(chain.historicalVolatility), "30-day, from the stock"),
    figure("Call volume", Number.isFinite(callVol) ? whole.format(callVol) : "–", t.callVolume != null ? "today, all expiries" : "shown strikes"),
    figure("Put volume", Number.isFinite(putVol) ? whole.format(putVol) : "–", t.putVolume != null ? "today, all expiries" : "shown strikes"),
    figure("Put/call ratio", Number.isFinite(ratio) ? ratio.toFixed(2) : "–", ratio === null ? "" : ratio > 1 ? "more puts traded" : "more calls traded")
  );
  const most = chain.summary.mostActive;
  els.active.replaceChildren();
  if (most.length) {
    els.active.append(el("span", "figure-label mr-1", "Most traded"));
    for (const c of most) {
      els.active.append(el("span", "pill border border-granite-300 bg-white text-granite-800", `${strikeText(c.strike)} ${c.right === "C" ? "call" : "put"} · ${whole.format(c.volume)}`));
    }
  }
}

function sideCells(c, itm, busiest) {
  const cells = [
    num(c?.bid), num(c?.ask), num(c?.last),
    Number.isFinite(c?.volume) ? whole.format(c.volume) : "–",
    Number.isFinite(c?.openInterest) ? whole.format(c.openInterest) : "–",
    pct(c?.iv),
    Number.isFinite(c?.delta) ? deltaText(c.delta) : "–",
  ];
  return cells.map((text, i) => {
    const td = el("td", `${itm ? "itm " : ""}${i === 3 && busiest ? "font-semibold text-granite-900" : ""}`, text);
    return td;
  });
}

function renderChain(chain) {
  const byStrike = new Map();
  for (const c of chain.contracts) {
    const row = byStrike.get(c.strike) ?? {};
    row[c.right] = c;
    byStrike.set(c.strike, row);
  }
  const busiest = new Set(chain.summary.mostActive.map((c) => `${c.strike}${c.right}`));
  const strikes = [...byStrike.keys()].sort((a, b) => a - b);
  const rows = [];
  let priceDrawn = false;
  for (const strike of strikes) {
    if (!priceDrawn && strike > chain.price) {
      rows.push(priceRow(chain));
      priceDrawn = true;
    }
    const { C, P } = byStrike.get(strike);
    const tr = el("tr");
    const th = el("th", "strike-col", strikeText(strike));
    th.scope = "row";
    tr.append(...sideCells(C, strike < chain.price, busiest.has(`${strike}C`)), th, ...sideCells(P, strike > chain.price, busiest.has(`${strike}P`)));
    rows.push(tr);
  }
  if (!priceDrawn) rows.push(priceRow(chain));
  els.chain.replaceChildren(...rows);
  els.caption.textContent = `${chain.symbol} options expiring ${expiryLabel(chain.expiry)}`;
}

/** The stock's price as a ruled line between the strikes around it. */
function priceRow(chain) {
  const tr = el("tr", "price-row");
  const td = el("td", "", `${chain.symbol} ${price2.format(chain.price)} ${chain.currency}`);
  td.colSpan = 15;
  tr.append(td);
  return tr;
}

function fillExpiries(chain) {
  els.expiry.replaceChildren(
    ...chain.expirations.map((e) => {
      const option = el("option", "", expiryLabel(e));
      option.value = e;
      return option;
    })
  );
  els.expiry.value = chain.expiry;
  els.expiry.disabled = false;
}

let loadedSymbol = null;

async function load(expiry = null) {
  const symbol = els.symbol.value.trim().toUpperCase();
  if (!symbol) {
    els.symbol.focus();
    return;
  }
  if (symbol !== loadedSymbol) expiry = null;
  els.load.disabled = true;
  els.wrap.setAttribute("aria-busy", "true");
  els.loaded.textContent = `Loading ${symbol} options… this takes a few seconds`;
  const result = await window.api.getOptionChain(symbol, expiry);
  els.load.disabled = false;
  els.wrap.setAttribute("aria-busy", "false");
  if (!result.ok) {
    els.loaded.textContent = "";
    showMessage(`No options for ${symbol}`, result.error);
    return;
  }
  const chain = result.chain;
  loadedSymbol = symbol;
  localStorage.setItem("optionsSymbol", symbol);
  els.message.classList.add("hidden");
  els.section.classList.remove("hidden");
  els.loaded.replaceChildren(`${chain.symbol} · loaded ${new Date(chain.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`);
  if (chain.delayed) els.loaded.append(" ", el("span", "pill border border-amber-300 bg-amber-50 text-amber-900", "Delayed"));
  fillExpiries(chain);
  renderFigures(chain);
  renderChain(chain);
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  load();
});
els.expiry.addEventListener("change", () => load(els.expiry.value));

window.api.onStatus((s) => paintStatus(els.status, s));
window.api.getState().then(({ status, stocks }) => {
  paintStatus(els.status, status);
  els.watchlist.replaceChildren(...stocks.map((s) => Object.assign(document.createElement("option"), { value: s.symbol })));
  const remembered = localStorage.getItem("optionsSymbol");
  const first = remembered ?? stocks.find((s) => !s.symbol.includes(":"))?.symbol ?? stocks[0]?.symbol;
  if (first) {
    els.symbol.value = first;
    load();
  } else {
    showMessage("Pick a stock", "Type a symbol such as AAPL to see its options.");
  }
});
