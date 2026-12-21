/**
 * Option maths and chain helpers, free of any feed: Black-Scholes prices and
 * greeks (for the demo chain and the Scout's checks), picking strikes near
 * the money, and the chain summary.
 */

const DAY = 86_400_000;

/** Standard normal CDF (Abramowitz–Stegun 26.2.17, error < 7.5e-8). */
export function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

const normPdf = (x) => 0.3989422804014327 * Math.exp((-x * x) / 2);

/**
 * Black-Scholes price and greeks for a European option.
 * @param {{ S: number, K: number, T: number, sigma: number, r?: number, right: "C"|"P" }} o  T in years
 * @returns {{ price, delta, gamma, vega, theta }} vega per 1 vol point, theta per day
 */
export function blackScholes({ S, K, T, sigma, r = 0.04, right }) {
  if (T <= 0 || sigma <= 0) {
    const intrinsic = Math.max(0, right === "C" ? S - K : K - S);
    return { price: intrinsic, delta: right === "C" ? (S > K ? 1 : 0) : S < K ? -1 : 0, gamma: 0, vega: 0, theta: 0 };
  }
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + (sigma * sigma) / 2) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const disc = Math.exp(-r * T);
  const call = right === "C";
  const price = call ? S * normCdf(d1) - K * disc * normCdf(d2) : K * disc * normCdf(-d2) - S * normCdf(-d1);
  const delta = call ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = normPdf(d1) / (S * sigma * sqrtT);
  const vega = (S * normPdf(d1) * sqrtT) / 100;
  const thetaYear = call
    ? (-S * normPdf(d1) * sigma) / (2 * sqrtT) - r * K * disc * normCdf(d2)
    : (-S * normPdf(d1) * sigma) / (2 * sqrtT) + r * K * disc * normCdf(-d2);
  return { price, delta, gamma, vega, theta: thetaYear / 365 };
}

/** "20270115" → the expiry's close (16:00 New York, taken as 21:00 UTC) in ms. */
export function expiryTime(yyyymmdd) {
  const m = String(yyyymmdd).match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 21);
}

/** Years and whole days from now to an expiry. */
export function timeToExpiry(yyyymmdd, now = Date.now()) {
  const t = expiryTime(yyyymmdd);
  if (t === null) return null;
  const ms = Math.max(0, t - now);
  return { years: ms / (365 * DAY), days: Math.ceil(ms / DAY) };
}

/** Expirations that haven't passed yet, soonest first. */
export function futureExpirations(expirations, now = Date.now()) {
  return [...new Set(expirations)].filter((e) => (expiryTime(e) ?? 0) > now).sort();
}

/**
 * The strikes around the price: up to `count` nearest, within ±`range` (0.2 = 20%).
 * IBKR lists every strike of every expiry, so far ones are dropped first.
 */
export function strikesNear(strikes, price, count = 20, range = 0.2) {
  if (!Number.isFinite(price) || price <= 0) return [];
  return [...new Set(strikes)]
    .filter((k) => Math.abs(k - price) / price <= range)
    .sort((a, b) => Math.abs(a - price) - Math.abs(b - price))
    .slice(0, count)
    .sort((a, b) => a - b);
}

/** Midpoint of bid and ask when both are sound, else the last price. */
export function mid(c) {
  if (c.bid > 0 && c.ask > 0 && c.ask >= c.bid) return (c.bid + c.ask) / 2;
  return c.last > 0 ? c.last : null;
}

/** Spread as a share of the midpoint, or null. */
export function spreadPct(c) {
  const m = mid(c);
  return m && c.bid > 0 && c.ask > 0 ? ((c.ask - c.bid) / m) * 100 : null;
}

/**
 * Totals and the most traded contracts of the loaded chain.
 * @param {{ strike, right, volume, openInterest }[]} contracts
 */
export function chainSummary(contracts) {
  const sum = (right, key) => contracts.filter((c) => c.right === right).reduce((s, c) => s + (Number.isFinite(c[key]) ? c[key] : 0), 0);
  const callVolume = sum("C", "volume");
  const putVolume = sum("P", "volume");
  return {
    callVolume,
    putVolume,
    callOpenInterest: sum("C", "openInterest"),
    putOpenInterest: sum("P", "openInterest"),
    putCallRatio: callVolume > 0 ? putVolume / callVolume : null,
    mostActive: contracts
      .filter((c) => c.volume > 0)
      .sort((a, b) => b.volume - a.volume)
      .slice(0, 5)
      .map((c) => ({ strike: c.strike, right: c.right, volume: c.volume, openInterest: c.openInterest ?? null })),
  };
}
