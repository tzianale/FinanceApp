import { test } from "node:test";
import assert from "node:assert/strict";
import { valuePosition, buildPortfolio } from "../src/portfolio.mjs";

const base = { key: "k", account: "U1", symbol: "AAPL", secType: "STK", currency: "USD", multiplier: 1, delayed: false };

test("long stock position", () => {
  const p = valuePosition({ ...base, quantity: 10, avgCost: 150, price: 165 });
  assert.equal(p.cost, 1500);
  assert.equal(p.marketValue, 1650);
  assert.equal(p.pnl, 150);
  assert.equal(p.pnlPct, 10);
});

test("short position gains when the price falls", () => {
  const p = valuePosition({ ...base, quantity: -5, avgCost: 100, price: 90 });
  assert.equal(p.pnl, 50);
  assert.equal(p.pnlPct, 10);
});

test("options: avgCost is per contract, price per share", () => {
  // 2 contracts bought at 3.50 a share = 350 per contract; now 4.00 a share.
  const p = valuePosition({ ...base, secType: "OPT", quantity: 2, avgCost: 350, multiplier: 100, price: 4 });
  assert.equal(p.cost, 700);
  assert.equal(p.marketValue, 800);
  assert.equal(p.pnl, 100);
});

test("positions without a price are counted but not valued", () => {
  const p = valuePosition({ ...base, quantity: 1, avgCost: 10, price: null });
  assert.equal(p.marketValue, null);
  assert.equal(p.pnl, null);
});

test("totals are per currency and sorted by size", () => {
  const { positions, totals } = buildPortfolio([
    { ...base, symbol: "NESN", currency: "CHF", quantity: 10, avgCost: 90, price: 80 },
    { ...base, symbol: "AAPL", quantity: 10, avgCost: 150, price: 200 },
    { ...base, symbol: "MSFT", quantity: 1, avgCost: 400, price: null },
  ]);
  assert.deepEqual(positions.map((p) => p.symbol), ["AAPL", "NESN", "MSFT"]);
  const usd = totals.find((t) => t.currency === "USD");
  assert.equal(usd.marketValue, 2000);
  assert.equal(usd.pnl, 500);
  assert.equal(usd.missing, 1);
  const chf = totals.find((t) => t.currency === "CHF");
  assert.equal(chf.pnl, -100);
  assert.equal(totals[0].currency, "USD");
});

import { totalInBase } from "../src/portfolio.mjs";

test("today's P/L per position, in the position's currency when IBKR's value matches", () => {
  const p = valuePosition({ ...base, quantity: 10, avgCost: 150, price: 165, dailyPnL: 15, pnlValue: 1650 });
  assert.equal(p.dayPnL, 15);
  assert.ok(Math.abs(p.dayPct - (15 / 1635) * 100) < 1e-9);
  assert.equal(p.dayInBase, false);
  const inChf = valuePosition({ ...base, quantity: 10, avgCost: 150, price: 165, dailyPnL: 13, pnlValue: 1460 });
  assert.equal(inChf.dayInBase, true, "IBKR's value is in another currency");
});

test("total in base currency uses IBKR's exchange rates", () => {
  const { totals } = buildPortfolio([
    { ...base, key: "a", quantity: 10, avgCost: 100, price: 110, dailyPnL: 5, pnlValue: 1100 },
    { ...base, key: "b", symbol: "NESN", currency: "CHF", quantity: 10, avgCost: 80, price: 90, dailyPnL: -2, pnlValue: 900 },
  ]);
  const total = totalInBase(totals, [{ id: "U1", currency: "CHF", rates: { USD: 0.9 } }]);
  assert.equal(total.currency, "CHF");
  assert.equal(total.marketValue, 1100 * 0.9 + 900);
  assert.equal(total.pnl, 100 * 0.9 + 100);
  assert.equal(total.dayPnL, 5 * 0.9 - 2);
  assert.equal(totalInBase(totals, [{ id: "U1", currency: "CHF", rates: {} }]), null, "missing rate: no partial total");
  assert.equal(totalInBase(totals, [{ id: "U1", currency: "CHF" }, { id: "U2", currency: "USD" }]), null);
});
