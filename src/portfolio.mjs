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
