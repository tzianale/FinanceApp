/**
 * Portfolio maths, kept free of Electron and IBKR so it can be tested alone.
 *
 * A raw position is what the feed knows:
 *   { key, account, symbol, secType, currency, quantity, avgCost, multiplier, price, delayed,
 *     dailyPnL?, pnlValue? }
 * dailyPnL and pnlValue come from IBKR's per-position P&L, in one currency
 * that IBKR doesn't name: the position's own or the account's base currency.
 *
 * IBKR reports avgCost per share for stocks but per contract (already
 * multiplied) for options and futures, so cost is avgCost × quantity while
 * market value is price × quantity × multiplier.
 */

/** Adds market value, cost and profit/loss to a raw position. */
export function valuePosition(raw) {
  const multiplier = raw.multiplier > 0 ? raw.multiplier : 1;
  const cost = raw.avgCost * raw.quantity;
  const hasPrice = Number.isFinite(raw.price) && raw.price > 0;
  const marketValue = hasPrice ? raw.price * raw.quantity * multiplier : null;
  const pnl = hasPrice ? marketValue - cost : null;
  const pnlPct = hasPrice && cost !== 0 ? (pnl / Math.abs(cost)) * 100 : null;
  // Today's change. IBKR's market value tells which currency its P&L is in:
  // if it matches ours it's the position's currency, otherwise the account's.
  let dayPnL = null;
  let dayPct = null;
  let dayInBase = false;
  if (Number.isFinite(raw.dailyPnL)) {
    dayPnL = raw.dailyPnL;
    const start = Number.isFinite(raw.pnlValue) ? raw.pnlValue - raw.dailyPnL : null;
    if (start) dayPct = (raw.dailyPnL / Math.abs(start)) * 100;
    if (Number.isFinite(raw.pnlValue) && marketValue) dayInBase = Math.abs(raw.pnlValue / marketValue - 1) > 0.05;
  }
  return { ...raw, multiplier, cost, marketValue, pnl, pnlPct, dayPnL, dayPct, dayInBase };
}

/**
 * Totals per currency. Positions without a price yet are left out of the
 * value and P/L, and counted in `missing`.
 */
export function totalsByCurrency(valued) {
  const totals = new Map();
  for (const p of valued) {
    const t = totals.get(p.currency) ?? { currency: p.currency, marketValue: 0, cost: 0, pnl: 0, missing: 0, dayPnL: null };
    if (p.dayPnL !== null && p.dayPnL !== undefined && !p.dayInBase) t.dayPnL = (t.dayPnL ?? 0) + p.dayPnL;
    if (p.marketValue === null) {
      t.missing += 1;
    } else {
      t.marketValue += p.marketValue;
      t.cost += p.cost;
      t.pnl += p.pnl;
    }
    totals.set(p.currency, t);
  }
  return [...totals.values()]
    .map((t) => ({ ...t, pnlPct: t.cost !== 0 ? (t.pnl / Math.abs(t.cost)) * 100 : null }))
    .sort((a, b) => Math.abs(b.marketValue) - Math.abs(a.marketValue));
}

/**
 * All positions in the account's base currency, using IBKR's exchange rates
 * (account.rates: currency -> value of one unit in base). Null when the
 * accounts have different base currencies or a rate is missing, so a partial
 * sum is never shown as the total.
 */
export function totalInBase(totals, accounts = []) {
  const bases = new Set(accounts.map((a) => a.currency).filter(Boolean));
  if (bases.size !== 1 || !totals.length) return null;
  const [base] = bases;
  const rates = { [base]: 1 };
  for (const a of accounts) Object.assign(rates, a.rates ?? {});
  rates[base] = 1;
  const sum = { currency: base, marketValue: 0, cost: 0, pnl: 0, dayPnL: 0, missing: 0 };
  let dayKnown = true;
  for (const t of totals) {
    const rate = rates[t.currency];
    if (!Number.isFinite(rate) || rate <= 0) return null;
    sum.marketValue += t.marketValue * rate;
    sum.cost += t.cost * rate;
    sum.pnl += t.pnl * rate;
    sum.missing += t.missing;
    if (t.dayPnL === null) dayKnown = false;
    else sum.dayPnL += t.dayPnL * rate;
  }
  return {
    ...sum,
    dayPnL: dayKnown ? sum.dayPnL : null,
    pnlPct: sum.cost !== 0 ? (sum.pnl / Math.abs(sum.cost)) * 100 : null,
    currencies: totals.length,
  };
}

/** Sorted, valued positions plus totals, ready for the window. */
export function buildPortfolio(rawPositions, accounts = []) {
  const positions = rawPositions
    .map(valuePosition)
    .sort((a, b) => Math.abs(b.marketValue ?? 0) - Math.abs(a.marketValue ?? 0) || a.symbol.localeCompare(b.symbol));
  const totals = totalsByCurrency(positions);
  return { positions, totals, baseTotal: totalInBase(totals, accounts) };
}

const TYPE_NAMES = { STK: "Stocks", OPT: "Options", FUT: "Futures", ETF: "ETFs", BOND: "Bonds", CASH: "Forex", FOP: "Futures options", WAR: "Warrants", FUND: "Funds" };

/**
 * Where the money is: shares of gross position value (shorts count by size)
 * by currency, industry, type and largest holdings, in the base currency.
 * Null when positions in several currencies can't be converted.
 */
export function allocation(positions, accounts = []) {
  const priced = positions.filter((p) => p.marketValue !== null && p.marketValue !== 0);
  if (!priced.length) return null;
  const currencies = new Set(priced.map((p) => p.currency));
  const bases = new Set(accounts.map((a) => a.currency).filter(Boolean));
  let base = bases.size === 1 ? [...bases][0] : null;
  const rates = {};
  for (const a of accounts) Object.assign(rates, a.rates ?? {});
  if (base) rates[base] = 1;
  if (!base && currencies.size === 1) {
    base = [...currencies][0];
    rates[base] = 1;
  }
  if (!base || [...currencies].some((c) => !Number.isFinite(rates[c]) || rates[c] <= 0)) return null;

  const rows = priced.map((p) => ({ ...p, size: Math.abs(p.marketValue) * rates[p.currency] }));
  const total = rows.reduce((s, r) => s + r.size, 0);
  const group = (keyOf, limit = 6) => {
    const sums = new Map();
    for (const r of rows) {
      const key = keyOf(r);
      sums.set(key, (sums.get(key) ?? 0) + r.size);
    }
    const sorted = [...sums].map(([label, value]) => ({ label, value, share: (value / total) * 100 })).sort((a, b) => b.value - a.value);
    if (sorted.length <= limit) return sorted;
    // Fold the tail into one "Other" row instead of an endless list.
    const rest = sorted.slice(limit - 1);
    const value = rest.reduce((s, x) => s + x.value, 0);
    return [...sorted.slice(0, limit - 1), { label: `Other (${rest.length})`, value, share: (value / total) * 100 }];
  };
  const types = new Set(rows.map((r) => r.secType));
  return {
    currency: base,
    total,
    byCurrency: group((r) => r.currency),
    byIndustry: rows.some((r) => r.industry) ? group((r) => r.industry || "Unknown") : null,
    byType: types.size > 1 ? group((r) => TYPE_NAMES[r.secType] ?? r.secType) : null,
    holdings: group((r) => r.symbol, 6),
  };
}
