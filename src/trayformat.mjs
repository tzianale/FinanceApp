/** Text for the tray menu and tooltip, kept free of Electron so it can be tested. */

const MAX_MENU_STOCKS = 10;
const MAX_TOOLTIP_STOCKS = 4;

const price = (v) => v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const percent = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;

/** One line per stock, e.g. "AAPL  231.20 USD  +1.25%". */
export function stockLine(stock) {
  if (stock.price === null) return `${stock.symbol}  –`;
  const change = stock.dayChange ?? stock.sessionChange;
  const parts = [stock.symbol, `${price(stock.price)}${stock.currency ? ` ${stock.currency}` : ""}`];
  if (change !== null && change !== undefined) parts.push(percent(change));
  return parts.join("  ");
}

/** Lines for the watchlist part of the menu, with "N more" when it doesn't fit. */
export function menuStockLines(stocks) {
  const lines = stocks.slice(0, MAX_MENU_STOCKS).map(stockLine);
  if (stocks.length > MAX_MENU_STOCKS) lines.push(`${stocks.length - MAX_MENU_STOCKS} more…`);
  return lines;
}

/** Tooltip shown when hovering the tray icon. */
export function tooltip(stocks, statusLabel) {
  const lines = stocks.slice(0, MAX_TOOLTIP_STOCKS).map(stockLine);
  if (stocks.length > MAX_TOOLTIP_STOCKS) lines.push(`and ${stocks.length - MAX_TOOLTIP_STOCKS} more`);
  return ["Finance App", statusLabel, ...lines].filter(Boolean).join("\n");
}

/** Short text next to the macOS menu bar icon: the first stock's change. */
export function menuBarTitle(stocks) {
  const first = stocks.find((s) => s.price !== null);
  if (!first) return "";
  const change = first.dayChange ?? first.sessionChange;
  return change === null || change === undefined ? first.symbol : `${first.symbol} ${percent(change)}`;
}

export const STATUS_LABELS = {
  live: "Live prices",
  demo: "Demo data",
  connecting: "Connecting…",
  offline: "Offline, retrying",
  "no-key": "No Finnhub API key",
  "auth-error": "Finnhub key rejected",
  "no-gateway": "TWS not running",
  "client-id-in-use": "TWS client ID in use",
};
