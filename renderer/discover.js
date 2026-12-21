/**
 * Discover: IBKR's market scanner, top gainers, losers and most active
 * stocks per market, with one click to put a stock on the watchlist.
 */

const els = {
  status: document.getElementById("status"),
  kinds: document.getElementById("kinds"),
  markets: document.getElementById("markets"),
  refresh: document.getElementById("refresh"),
  scanned: document.getElementById("scanned"),
  message: document.getElementById("message"),
  messageTitle: document.getElementById("message-title"),
  messageText: document.getElementById("message-text"),
  wrap: document.getElementById("results-wrap"),
  caption: document.getElementById("results-caption"),
  results: document.getElementById("results"),
};

const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const state = { kind: "gainers", market: "US", request: 0 };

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
  els.wrap.classList.add("hidden");
}

function press(group, attr, value) {
  for (const button of group.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset[attr] === value));
  }
}

function label() {
  const kind = els.kinds.querySelector(`[data-kind="${state.kind}"]`).textContent;
  const market = els.markets.querySelector(`[data-market="${state.market}"]`).textContent;
  return `${kind}, ${market}`;
}

function row(r) {
  const tr = el("tr", "transition-colors hover:bg-granite-50");
  tr.append(el("td", "px-4 py-3 text-left font-display font-semibold text-granite-600", String(r.rank)));

  const stock = el("th", "px-4 py-3 text-left font-normal");
  stock.scope = "row";
  stock.append(el("span", "font-display text-[17px] font-semibold text-granite-900", r.symbol));
  if (r.delayed) stock.append(" ", el("span", "pill ml-1 border border-amber-300 bg-amber-50 text-amber-900", "Delayed"));
  stock.append(el("span", "block truncate text-sm text-granite-700", r.name ?? ""));
  tr.append(stock);

  tr.append(el("td", "px-4 py-3 font-display text-[17px] font-semibold text-granite-900", r.price !== null ? `${money.format(r.price)} ${r.currency ?? ""}`.trim() : "–"));
  const tone = r.change === null ? "text-granite-600" : r.change >= 0 ? "text-emerald-700" : "text-red-700";
  tr.append(el("td", `px-4 py-3 font-display font-semibold ${tone}`, r.change !== null ? `${r.change >= 0 ? "+" : ""}${r.change.toFixed(2)}%` : "–"));

  const action = el("td", "px-4 py-3");
  if (r.onList) {
    action.append(el("span", "pill border border-granite-300 text-granite-600", "On your list"));
  } else {
    const add = el("button", "row-action border border-granite-300", "Add");
    add.type = "button";
    add.setAttribute("aria-label", `Add ${r.symbol} to the watchlist`);
    add.addEventListener("click", async () => {
      add.disabled = true;
      const result = await window.api.addStock(r.symbol);
      if (result.ok) {
        r.onList = true;
        action.replaceChildren(el("span", "pill border border-emerald-600 text-emerald-800", "Added"));
      } else {
        add.disabled = false;
        add.textContent = "Retry";
        add.title = result.error;
      }
    });
    action.append(add);
  }
  tr.append(action);
  return tr;
}

async function load() {
  const request = ++state.request;
  press(els.kinds, "kind", state.kind);
  press(els.markets, "market", state.market);
  els.wrap.setAttribute("aria-busy", "true");
  els.scanned.textContent = "Scanning…";
  if (els.wrap.classList.contains("hidden")) showMessage("Scanning…", "Asking IBKR for the list. This takes a few seconds.");
  else els.results.classList.add("opacity-50");

  const result = await window.api.scanMarket(state.kind, state.market);
  if (request !== state.request) return; // a newer choice was made meanwhile
  els.results.classList.remove("opacity-50");
  els.wrap.setAttribute("aria-busy", "false");
  if (!result.ok) {
    els.scanned.textContent = "";
    showMessage("Couldn't scan this market", result.error);
    return;
  }
  els.scanned.textContent = `Scanned at ${clock.format(result.at)}`;
  if (!result.results.length) {
    showMessage("Nothing on this list right now", "The market may be closed. Try another list or market.");
    return;
  }
  els.message.classList.add("hidden");
  els.wrap.classList.remove("hidden");
  els.caption.textContent = label();
  els.results.replaceChildren(...result.results.map(row));
}

els.kinds.addEventListener("click", (event) => {
  const kind = event.target.closest("button")?.dataset.kind;
  if (kind && kind !== state.kind) {
    state.kind = kind;
    load();
  }
});
els.markets.addEventListener("click", (event) => {
  const market = event.target.closest("button")?.dataset.market;
  if (market && market !== state.market) {
    state.market = market;
    load();
  }
});
els.refresh.addEventListener("click", load);

window.api.onStatus((s) => paintStatus(els.status, s));
window.api.getState().then(({ status }) => paintStatus(els.status, status));
load();
