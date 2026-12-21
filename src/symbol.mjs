/**
 * Symbols are typed as TICKER for US stocks, or MARKET:TICKER elsewhere,
 * e.g. SIX:NESN.
 */
export const SYMBOL_PATTERN = /^([A-Z]{2,10}:)?[A-Z0-9][A-Z0-9.\-]{0,19}$/;

export function normalizeSymbol(input) {
  return String(input ?? "").trim().toUpperCase().replace(/\s+/g, "");
}

/** Markets outside the US, by the prefix used in symbols, with IBKR's exchange code. */
export const IBKR_MARKETS = {
  SIX: { primaryExch: "EBS", currency: "CHF", name: "SIX Swiss Exchange" },
  LSE: { primaryExch: "LSE", currency: "GBP", name: "London Stock Exchange" },
  XETRA: { primaryExch: "IBIS", currency: "EUR", name: "Xetra" },
  AMS: { primaryExch: "AEB", currency: "EUR", name: "Euronext Amsterdam" },
  PAR: { primaryExch: "SBF", currency: "EUR", name: "Euronext Paris" },
  MIL: { primaryExch: "BVME", currency: "EUR", name: "Borsa Italiana" },
  TSE: { primaryExch: "TSEJ", currency: "JPY", name: "Tokyo Stock Exchange" },
  HKEX: { primaryExch: "SEHK", currency: "HKD", name: "Hong Kong Stock Exchange" },
  ASX: { primaryExch: "ASX", currency: "AUD", name: "Australian Securities Exchange" },
  TSX: { primaryExch: "TSE", currency: "CAD", name: "Toronto Stock Exchange" },
};

/** US listing exchanges; their stocks are written without a prefix. */
export const US_EXCHANGES = new Set(["NASDAQ", "NYSE", "ARCA", "AMEX", "BATS", "IEX"]);

/** IBKR writes share classes with a space ("BRK B"); symbols use a dot. */
const toTicker = (ibkrSymbol) => ibkrSymbol.trim().replace(/\s+/g, ".");
const fromTicker = (ticker) => ticker.replace(".", " ");

/**
 * Builds the IBKR stock contract for a symbol, or null if the market is unknown.
 * @param {string} symbol  e.g. "AAPL", "BRK.B", "SIX:NESN"
 */
export function toIbkrContract(symbol) {
  const [market, ticker] = symbol.includes(":") ? symbol.split(":") : ["US", symbol];
  if (market === "US") {
    return { symbol: fromTicker(ticker), secType: "STK", exchange: "SMART", currency: "USD" };
  }
  const info = IBKR_MARKETS[market];
  if (!info) return null;
  return { symbol: fromTicker(ticker), secType: "STK", exchange: "SMART", primaryExch: info.primaryExch, currency: info.currency };
}

/**
 * The app's symbol for an IBKR stock, or null for markets the app doesn't cover.
 * @param {{ symbol: string, primaryExch: string, currency: string }} contract
 */
export function fromIbkrContract({ symbol, primaryExch, currency }) {
  if (!symbol) return null;
  const exchange = String(primaryExch ?? "").toUpperCase();
  if (currency === "USD" && US_EXCHANGES.has(exchange)) return toTicker(symbol);
  for (const [prefix, info] of Object.entries(IBKR_MARKETS)) {
    if (info.primaryExch === exchange && info.currency === currency) return `${prefix}:${toTicker(symbol)}`;
  }
  return null;
}

// Legal forms and acronyms that stay in capitals.
const KEEP_UPPER = new Set(["SA", "AG", "NV", "SE", "PLC", "ASA", "AB", "ADR", "ETF", "REIT", "LP", "US", "USA", "UK", "II", "III", "IV", "SPA", "BV", "KGAA", "NA", "SPDR", "S&P", "AMD", "IBM", "ASML", "UBS", "BMW", "SAP", "HSBC"]);

/** "APPLE INC" -> "Apple Inc", "NESTLE SA-REG" -> "Nestle SA-Reg". Mixed-case names are kept. */
export function niceCompanyName(name) {
  if (!name) return null;
  const text = String(name).trim();
  if (text !== text.toUpperCase()) return text;
  return text.replace(/[A-Z0-9&.']+/g, (word) => {
    const bare = word.replace(/\./g, "");
    if (KEEP_UPPER.has(bare) || /\d/.test(word)) return word;
    return word[0] + word.slice(1).toLowerCase();
  });
}

/** Readable market name for a symbol, e.g. "SIX Swiss Exchange". */
export function marketName(symbol, primaryExch) {
  if (!symbol.includes(":")) return primaryExch && US_EXCHANGES.has(primaryExch) ? primaryExch : "US";
  return IBKR_MARKETS[symbol.split(":")[0]]?.name ?? symbol.split(":")[0];
}
