let settings = null;

function bannerText(state) {
  const where = settings ? `${settings.ibkr.host}:${settings.ibkr.port}` : "";
  switch (state) {
    case "no-gateway":
      return `Can't reach TWS or IB Gateway at ${where}. Start it and turn on API connections, or check the port.`;
    case "client-id-in-use":
      return "Another app is connected to TWS with the same client ID. Pick a different one.";
    default:
      return null;
  }
}

const priceFormat = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const els = {
  status: document.getElementById("status"),
  banner: document.getElementById("key-banner"),
  bannerText: document.getElementById("key-banner-text"),
  list: document.getElementById("stocks"),
  empty: document.getElementById("empty"),
  count: document.getElementById("count"),
  board: document.getElementById("board"),
  form: document.getElementById("add-form"),
  input: document.getElementById("symbol"),
  error: document.getElementById("add-error"),
  template: document.getElementById("stock-card"),
};

const previousPrices = new Map();

function renderStatus(state) {
  paintStatus(els.status, state);

  const text = bannerText(state);
  els.banner.classList.toggle("hidden", !text);
  if (text) els.bannerText.textContent = text;
}

function sparkline(svg, history, rising) {
  const line = svg.querySelector("polyline");
  const fill = svg.querySelector(".spark-fill");
  if (history.length < 2) {
    line.setAttribute("points", "");
    fill.setAttribute("points", "");
    return;
  }
  const min = Math.min(...history);
  const max = Math.max(...history);
  const range = max - min || 1;
  const step = 100 / (history.length - 1);
  const points = history.map((p, i) => `${(i * step).toFixed(2)},${(28 - ((p - min) / range) * 26).toFixed(2)}`);
  line.setAttribute("points", points.join(" "));
  // The ridge: the line plus a flat tint down to the base, like a skyline.
  const color = rising ? "#11753F" : "#B8262A";
  line.setAttribute("stroke", color);
  fill.setAttribute("points", `0,30 ${points.join(" ")} 100,30`);
  fill.setAttribute("fill", color);
  fill.setAttribute("fill-opacity", "0.09");
}

// Cards are created once per symbol and updated in place, so a focused
// button or an open hover state survives the price updates.
const cards = new Map();
const latest = new Map();

function createCard(symbol) {
  const card = els.template.content.firstElementChild.cloneNode(true);
  card.dataset.symbol = symbol;
  const title = card.querySelector(".symbol");
  title.textContent = symbol;
  title.setAttribute("aria-label", `Open chart for ${symbol}`);
  title.addEventListener("click", () => openChart(latest.get(symbol)));
  // Clicking anywhere else on the card opens the chart too.
  card.addEventListener("click", (event) => {
    if (!event.target.closest("button")) openChart(latest.get(symbol));
  });

  const alertButton = card.querySelector(".set-alert");
  alertButton.setAttribute("aria-label", `Price alert for ${symbol}`);
  alertButton.addEventListener("click", () => openAlertDialog(latest.get(symbol)));

  const remove = card.querySelector(".remove");
  remove.setAttribute("aria-label", `Remove ${symbol}`);
  remove.addEventListener("click", () => window.api.removeStock(symbol));
  return card;
}

function fillCard(card, stock) {
  card.querySelector(".delayed").classList.toggle("hidden", !stock.delayed);

  const price = card.querySelector(".price");
  price.className = "price";
  if (stock.error && stock.price === null) {
    price.textContent = stock.error;
    price.className = "price !text-sm !font-medium !text-red-700";
  } else if (stock.price === null) {
    price.textContent = "Waiting for a trade…";
    price.className = "price !text-sm !font-medium !text-granite-600";
  } else {
    price.textContent = `${priceFormat.format(stock.price)} ${stock.currency ?? ""}`.trim();
    const before = previousPrices.get(stock.symbol);
    if (before !== undefined && before !== stock.price) {
      price.classList.add(stock.price > before ? "!text-emerald-700" : "!text-red-700");
    }
  }
  previousPrices.set(stock.symbol, stock.price);

  const change = card.querySelector(".change");
  change.className = "change";
  change.removeAttribute("title");
  const [c, label] =
    stock.dayChange !== null ? [stock.dayChange, "today"] : [stock.sessionChange, "this session"];
  if (c !== null && stock.price !== null) {
    change.textContent = `${c >= 0 ? "+" : ""}${c.toFixed(2)}% ${label}`;
    change.classList.add(c >= 0 ? "text-emerald-700" : "text-red-700");
    if (label === "today") change.title = `Previous close ${priceFormat.format(stock.prevClose)}`;
  } else {
    change.textContent = "\u00a0";
  }

  // Colour the chart like the change shown above it, so the two never disagree.
  const rising = c !== null ? c >= 0 : stock.history.at(-1) >= stock.history[0];
  sparkline(card.querySelector(".spark"), stock.history, rising);

  let updated = "No trades yet. The market may be closed.";
  if (stock.error) {
    updated = stock.price === null ? "Check the symbol and your market data permissions." : stock.error;
  } else if (stock.isClose) {
    updated = "Last known price. Waiting for a live trade.";
  } else if (stock.updatedAt) {
    const when = isToday(stock.updatedAt) ? timeFormat.format(stock.updatedAt) : dateFormat.format(stock.updatedAt);
    updated = `Last trade ${when}`;
  } else if (stock.price !== null) {
    updated = "Saved price. Waiting for a new trade.";
  }
  card.querySelector(".updated").textContent = updated;
  const company = card.querySelector(".company");
  const name = stock.details?.company?.name;
  company.textContent = name ?? "";
  company.classList.toggle("hidden", !name);

  const line = card.querySelector(".alert-line");
  line.classList.toggle("hidden", !stock.alert);
  if (stock.alert) {
    const parts = [];
    if (stock.alert.above !== null) parts.push(`above ${priceFormat.format(stock.alert.above)}`);
    if (stock.alert.below !== null) parts.push(`below ${priceFormat.format(stock.alert.below)}`);
    if (stock.alert.move !== null && stock.alert.move !== undefined) parts.push(`moving ±${stock.alert.move}%`);
    if (stock.alert.extremes) parts.push("at a 52-week high or low");
    line.textContent = `Alert ${parts.join(" or ")}`;
  }
}


const alertEls = {
  dialog: document.getElementById("alert-dialog"),
  form: document.getElementById("alert-form"),
  symbol: document.getElementById("alert-symbol"),
  current: document.getElementById("alert-current"),
  above: document.getElementById("alert-above"),
  below: document.getElementById("alert-below"),
  error: document.getElementById("alert-error"),
  clear: document.getElementById("alert-clear"),
  cancel: document.getElementById("alert-cancel"),
  move: document.getElementById("alert-move"),
  extremes: document.getElementById("alert-extremes"),
};
let alertSymbol = null;

function openAlertDialog(stock) {
  alertSymbol = stock.symbol;
  alertEls.symbol.textContent = stock.symbol;
  alertEls.current.textContent =
    stock.price !== null ? `Now ${priceFormat.format(stock.price)} ${stock.currency ?? ""}`.trim() : "No price yet.";
  alertEls.above.value = stock.alert?.above ?? "";
  alertEls.below.value = stock.alert?.below ?? "";
  alertEls.move.value = stock.alert?.move ?? "";
  alertEls.extremes.checked = Boolean(stock.alert?.extremes);
  alertEls.clear.classList.toggle("hidden", !stock.alert);
  alertEls.error.classList.add("hidden");
  alertEls.dialog.showModal();
  alertEls.above.focus();
}

function closeAlertDialog() {
  alertEls.dialog.close();
  // The card was redrawn meanwhile; put focus back on its alert button.
  document.querySelector(`.stock-card[data-symbol="${CSS.escape(alertSymbol)}"] .set-alert`)?.focus();
}

async function saveAlert(alert) {
  const result = await window.api.setAlert(alertSymbol, alert);
  if (result.ok) {
    closeAlertDialog();
  } else {
    alertEls.error.textContent = result.error;
    alertEls.error.classList.remove("hidden");
  }
}

alertEls.form.addEventListener("submit", (event) => {
  event.preventDefault();
  saveAlert({
    above: alertEls.above.value,
    below: alertEls.below.value,
    move: alertEls.move.value,
    extremes: alertEls.extremes.checked,
  });
});
alertEls.clear.addEventListener("click", () => saveAlert(null));
alertEls.cancel.addEventListener("click", closeAlertDialog);

function isToday(ms) {
  return new Date(ms).toDateString() === new Date().toDateString();
}

function renderStocks(stocks) {
  latest.clear();
  stocks.forEach((stock, index) => {
    latest.set(stock.symbol, stock);
    let card = cards.get(stock.symbol);
    if (!card) {
      card = createCard(stock.symbol);
      cards.set(stock.symbol, card);
    }
    fillCard(card, stock);
    // Only move nodes that are out of place; moving a node drops its focus.
    if (els.list.children[index] !== card) els.list.insertBefore(card, els.list.children[index] ?? null);
  });
  for (const [symbol, card] of cards) {
    if (!latest.has(symbol)) {
      card.remove();
      cards.delete(symbol);
    }
  }
  chartOnStocks(stocks);
  els.empty.classList.toggle("hidden", stocks.length > 0);
  els.board.classList.toggle("hidden", stocks.length === 0);
  els.count.textContent = stocks.length ? `${stocks.length} ${stocks.length === 1 ? "stock" : "stocks"}` : "";
  paintMarkets();
}

/** Markets panel with IBKR's real sessions from the first watchlist stock on each market. */
function paintMarkets() {
  const live = {};
  const keys = [];
  for (const stock of latest.values()) {
    const key = marketKeyOf(stock.symbol);
    keys.push(key);
    if (!live[key] && stock.details?.hours) live[key] = stock.details.hours;
  }
  renderMarkets(live, keys);
}

function showError(message) {
  els.error.textContent = message;
  els.error.classList.toggle("hidden", !message);
  els.input.setAttribute("aria-invalid", message ? "true" : "false");
}

/** Adds a symbol to the watchlist; used by the form and by search suggestions. */
async function addSymbol(symbol) {
  if (!symbol) {
    showError("Search for a company or enter a ticker.");
    return false;
  }
  const result = await window.api.addStock(symbol);
  if (result.ok) {
    showError("");
    els.input.value = "";
  } else {
    showError(result.error);
  }
  els.input.focus();
  return result.ok;
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  addSymbol(els.input.value.trim());
});

els.input.addEventListener("input", () => showError(""));

window.api.onStockUpdate(renderStocks);
window.api.onStatus(renderStatus);

window.api.getState().then((state) => {
  settings = state.settings;
  const { stocks, status } = state;
  renderStocks(stocks);
  renderStatus(status);
});

paintMarkets();
setInterval(paintMarkets, 30000);
