/**
 * Symbols are typed as TICKER for US stocks, or MARKET:TICKER elsewhere,
 * e.g. SIX:NESN. Finnhub also accepts crypto pairs like BINANCE:BTCUSDT.
 */
export const SYMBOL_PATTERN = /^([A-Z]{2,10}:)?[A-Z0-9][A-Z0-9.\-]{0,19}$/;

export function normalizeSymbol(input) {
  return String(input ?? "").trim().toUpperCase().replace(/\s+/g, "");
}

/** Markets the IBKR feed understands, mapped to IBKR's exchange codes. */
export const IBKR_MARKETS = {
  SIX: { primaryExch: "EBS", currency: "CHF" },
  LSE: { primaryExch: "LSE", currency: "GBP" },
  XETRA: { primaryExch: "IBIS", currency: "EUR" },
  TSE: { primaryExch: "TSEJ", currency: "JPY" },
};

/**
 * Builds the IBKR stock contract for a symbol, or null if the market is unknown.
 * @param {string} symbol  e.g. "AAPL", "BRK.B", "SIX:NESN"
 */
export function toIbkrContract(symbol) {
  const [market, ticker] = symbol.includes(":") ? symbol.split(":") : ["US", symbol];
  if (market === "US") {
    // IBKR writes share classes with a space: BRK.B is "BRK B".
    return { symbol: ticker.replace(".", " "), secType: "STK", exchange: "SMART", currency: "USD" };
  }
  const info = IBKR_MARKETS[market];
  if (!info) return null;
  return { symbol: ticker, secType: "STK", exchange: "SMART", ...info };
}
