const STATUS = {
  live: { label: "Live", pill: "bg-emerald-100 text-emerald-800", dot: "bg-emerald-500" },
  demo: { label: "Demo data", pill: "bg-violet-100 text-violet-800", dot: "bg-violet-500" },
  connecting: { label: "Connecting", pill: "bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  offline: { label: "Offline, retrying", pill: "bg-amber-100 text-amber-900", dot: "bg-amber-500" },
  "no-key": { label: "No API key", pill: "bg-amber-100 text-amber-900", dot: "bg-amber-500" },
  "auth-error": { label: "Key rejected", pill: "bg-red-100 text-red-800", dot: "bg-red-500" },
  "no-gateway": { label: "TWS not running", pill: "bg-amber-100 text-amber-900", dot: "bg-amber-500" },
  "client-id-in-use": { label: "Client ID in use", pill: "bg-red-100 text-red-800", dot: "bg-red-500" },
};

let settings = null;

function bannerText(state) {
  const where = settings ? `${settings.ibkr.host}:${settings.ibkr.port}` : "";
  switch (state) {
    case "no-gateway":
      return `Can't reach TWS or IB Gateway at ${where}. Start it and turn on API connections, or check the port.`;
    case "client-id-in-use":
      return "Another app is connected to TWS with the same client ID. Pick a different one.";
    case "auth-error":
      return "Finnhub rejected your API key. Check it in Settings.";
    case "no-key":
      return "Add your free Finnhub API key to get live prices.";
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
  form: document.getElementById("add-form"),
  input: document.getElementById("symbol"),
  error: document.getElementById("add-error"),
  template: document.getElementById("stock-card"),
};

const previousPrices = new Map();

function renderStatus(state) {
  const s = STATUS[state] ?? STATUS.connecting;
  els.status.className = `pill ${s.pill}`;
  const dot = document.createElement("span");
  dot.className = `dot ${s.dot}`;
  els.status.replaceChildren(dot, s.label);

  const text = bannerText(state);
  els.banner.classList.toggle("hidden", !text);
  if (text) els.bannerText.textContent = text;
}

function sparkline(svg, history) {
  const line = svg.querySelector("polyline");
  if (history.length < 2) {
    line.setAttribute("points", "");
    return;
  }
  const min = Math.min(...history);
  const max = Math.max(...history);
  const range = max - min || 1;
  const step = 100 / (history.length - 1);
  const points = history.map((p, i) => `${(i * step).toFixed(2)},${(28 - ((p - min) / range) * 26).toFixed(2)}`);
  line.setAttribute("points", points.join(" "));
  line.setAttribute("stroke", history.at(-1) >= history[0] ? "#059669" : "#dc2626");
}

function renderCard(stock) {
  const card = els.template.content.firstElementChild.cloneNode(true);
  card.dataset.symbol = stock.symbol;
  card.querySelector(".symbol").textContent = stock.symbol;

  if (stock.delayed) card.querySelector(".delayed").classList.remove("hidden");

  const price = card.querySelector(".price");
  if (stock.error && stock.price === null) {
    price.textContent = stock.error;
    price.className = "price mt-1 text-sm font-medium text-red-700";
  } else if (stock.price === null) {
    price.textContent = "Waiting for a trade…";
    price.className = "price mt-1 text-base font-medium text-slate-500";
  } else {
    price.textContent = `${priceFormat.format(stock.price)} ${stock.currency ?? ""}`.trim();
    const before = previousPrices.get(stock.symbol);
    if (before !== undefined && before !== stock.price) {
      price.classList.add(stock.price > before ? "text-emerald-700" : "text-red-700");
    }
  }
  previousPrices.set(stock.symbol, stock.price);

  const change = card.querySelector(".change");
  if (stock.sessionChange !== null) {
    const c = stock.sessionChange;
    change.textContent = `${c >= 0 ? "+" : ""}${c.toFixed(2)}% this session`;
    change.classList.add(c >= 0 ? "text-emerald-700" : "text-red-700");
  } else {
    change.textContent = "\u00a0";
  }

  sparkline(card.querySelector(".spark"), stock.history);

  let updated = "No trades yet. The market may be closed.";
  if (stock.error) {
    updated = stock.price === null ? "Check the symbol and your market data permissions." : stock.error;
  } else if (stock.isClose) {
    updated = "Previous close. Waiting for a trade.";
  } else if (stock.updatedAt) {
    const when = isToday(stock.updatedAt) ? timeFormat.format(stock.updatedAt) : dateFormat.format(stock.updatedAt);
    updated = `Last trade ${when}`;
  } else if (stock.price !== null) {
    updated = "Saved price. Waiting for a new trade.";
  }
  card.querySelector(".updated").textContent = updated;

  const remove = card.querySelector(".remove");
  remove.setAttribute("aria-label", `Remove ${stock.symbol}`);
  remove.addEventListener("click", () => window.api.removeStock(stock.symbol));
  return card;
}

function isToday(ms) {
  return new Date(ms).toDateString() === new Date().toDateString();
}

function renderStocks(stocks) {
  els.list.replaceChildren(...stocks.map(renderCard));
  els.empty.classList.toggle("hidden", stocks.length > 0);
  els.count.textContent = stocks.length ? `${stocks.length} ${stocks.length === 1 ? "stock" : "stocks"}` : "";
}

function showError(message) {
  els.error.textContent = message;
  els.error.classList.toggle("hidden", !message);
  els.input.setAttribute("aria-invalid", message ? "true" : "false");
}

els.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const symbol = els.input.value.trim();
  if (!symbol) {
    showError("Enter a ticker symbol.");
    return;
  }
  const result = await window.api.addStock(symbol);
  if (result.ok) {
    showError("");
    els.input.value = "";
  } else {
    showError(result.error);
  }
  els.input.focus();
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

renderMarkets();
setInterval(renderMarkets, 30000);
