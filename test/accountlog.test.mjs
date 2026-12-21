import { test } from "node:test";
import assert from "node:assert/strict";
import { recordValue, totalAccountValue, sliceLog, demoAccountLog } from "../src/accountlog.mjs";
import { allocation, buildPortfolio } from "../src/portfolio.mjs";

test("one entry per day, the latest value wins", () => {
  let log = recordValue([], "2026-12-20", 100);
  log = recordValue(log, "2026-12-21", 101);
  log = recordValue(log, "2026-12-21", 103);
  log = recordValue(log, "2026-12-19", 99);
  assert.deepEqual(log, [{ day: "2026-12-19", value: 99 }, { day: "2026-12-20", value: 100 }, { day: "2026-12-21", value: 103 }]);
  assert.equal(recordValue(log, "2026-12-22", NaN), log);
  assert.deepEqual(sliceLog(log, 1, "2026-12-21").map((e) => e.day), ["2026-12-20", "2026-12-21"]);
});

test("account value adds accounts that share a currency", () => {
  assert.deepEqual(totalAccountValue([{ currency: "CHF", netLiquidation: 10 }, { currency: "CHF", netLiquidation: 5 }]), { currency: "CHF", value: 15 });
  assert.equal(totalAccountValue([{ currency: "CHF", netLiquidation: 10 }, { currency: "USD", netLiquidation: 5 }]), null);
});

test("demo history ends at today's value and skips weekends", () => {
  const log = demoAccountLog(1000, "2026-12-21", 30);
  assert.deepEqual(log.at(-1), { day: "2026-12-21", value: 1000 });
  assert.ok(log.every((e) => ![0, 6].includes(new Date(`${e.day}T12:00:00Z`).getUTCDay())));
});

const pos = (symbol, currency, value, extra = {}) => ({
  key: symbol, account: "U1", symbol, secType: "STK", currency, quantity: 1, avgCost: value, multiplier: 1, price: value, ...extra,
});

test("allocation in the base currency, with an Other row", () => {
  const { positions } = buildPortfolio([
    pos("AAPL", "USD", 600, { industry: "Technology" }),
    pos("NESN", "CHF", 300, { industry: "Consumer" }),
    pos("SPY", "USD", 100, { secType: "OPT", industry: "Funds" }),
  ]);
  const a = allocation(positions, [{ currency: "CHF", rates: { USD: 0.5 } }]);
  assert.equal(a.currency, "CHF");
  assert.equal(a.total, 300 + 300 + 50);
  assert.deepEqual(a.byCurrency.map((g) => g.label), ["USD", "CHF"], "USD 350 CHF beats CHF 300");
  assert.equal(Math.round(a.byCurrency[0].share), 54);
  assert.deepEqual(a.byType.map((g) => g.label), ["Stocks", "Options"]);
  assert.equal(allocation(positions, [{ currency: "CHF", rates: {} }]), null, "no rate, no mixed total");

  const many = buildPortfolio("ABCDEFGH".split("").map((s, i) => pos(s, "USD", 10 - i))).positions;
  const holdings = allocation(many, []).holdings;
  assert.equal(holdings.length, 6);
  assert.equal(holdings.at(-1).label, "Other (3)");
});
