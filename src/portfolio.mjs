/**
 * Portfolio maths, kept free of Electron and IBKR so it can be tested alone.
 *
 * A raw position is what the feed knows:
 *   { key, account, symbol, secType, currency, quantity, avgCost, multiplier, price, delayed }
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
  return { ...raw, multiplier, cost, marketValue, pnl, pnlPct };
}

/**
 * Totals per currency. Positions without a price yet are left out of the
 * value and P/L, and counted in `missing`.
 */
export function totalsByCurrency(valued) {
  const totals = new Map();
  for (const p of valued) {
    const t = totals.get(p.currency) ?? { currency: p.currency, marketValue: 0, cost: 0, pnl: 0, missing: 0 };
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

/** Sorted, valued positions plus totals, ready for the window. */
export function buildPortfolio(rawPositions) {
  const positions = rawPositions
    .map(valuePosition)
    .sort((a, b) => Math.abs(b.marketValue ?? 0) - Math.abs(a.marketValue ?? 0) || a.symbol.localeCompare(b.symbol));
  return { positions, totals: totalsByCurrency(positions) };
}
