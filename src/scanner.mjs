/**
 * Market scanner for the Discover page: which lists and markets it offers,
 * and how IBKR's answers become app symbols. Free of the TWS connection.
 */

/** The lists, by the name the app uses. `scan` is the ScanCode member name. */
export const SCANS = {
  gainers: { scan: "TOP_PERC_GAIN", label: "Top gainers" },
  losers: { scan: "TOP_PERC_LOSE", label: "Top losers" },
  active: { scan: "MOST_ACTIVE", label: "Most active" },
};

/**
 * Markets, with IBKR's usual location code and a pattern to find the right
 * code in TWS's scanner parameters if the usual one isn't offered.
 */
export const DISCOVER_MARKETS = [
  { key: "US", label: "US", code: "STK.US.MAJOR", match: /^US Stocks$|NYSE.*NASDAQ|US Major/i, prefix: "US" },
  { key: "SIX", label: "Zurich", code: "STK.EU.EBS", match: /swiss|SIX/i, prefix: "EU" },
  { key: "LSE", label: "London", code: "STK.EU.LSE", match: /london/i, prefix: "EU" },
  { key: "XETRA", label: "Frankfurt", code: "STK.EU.IBIS", match: /xetra/i, prefix: "EU" },
  { key: "TSE", label: "Tokyo", code: "STK.HK.TSE_JPN", match: /tokyo|japan/i, prefix: "HK" },
];

/** All <locationCode>s for stocks in TWS's scanner parameters XML, with display names. */
export function locationsFromXml(xml) {
  const found = [];
  const re = /<displayName>([^<]*)<\/displayName>\s*<locationCode>([^<]*)<\/locationCode>/g;
  let m;
  while ((m = re.exec(String(xml ?? "")))) {
    if (m[2].startsWith("STK.")) found.push({ name: m[1].trim(), code: m[2].trim() });
  }
  return found;
}

/**
 * Location code per market: the usual code when TWS offers it, otherwise the
 * first stock location whose name matches. Without parameters, the usual code.
 */
export function pickLocationCodes(locations) {
  const codes = {};
  for (const market of DISCOVER_MARKETS) {
    if (!locations?.length || locations.some((l) => l.code === market.code)) {
      codes[market.key] = market.code;
      continue;
    }
    const hit = locations.find((l) => l.code.startsWith(`STK.${market.prefix}`) && market.match.test(l.name));
    codes[market.key] = hit?.code ?? market.code;
  }
  return codes;
}

/** App symbol for a scanner result: the scan was per market, so the market is known. */
export function scanSymbol(marketKey, ibkrSymbol) {
  const ticker = String(ibkrSymbol ?? "").trim().replace(/\s+/g, ".");
  if (!ticker) return null;
  return marketKey === "US" ? ticker : `${marketKey}:${ticker}`;
}

/** Percent change from the previous close, or null. */
export function changePct(last, close) {
  return Number.isFinite(last) && Number.isFinite(close) && close > 0 ? ((last - close) / close) * 100 : null;
}
