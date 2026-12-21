import { test } from "node:test";
import assert from "node:assert/strict";
import { closeTime, summaryDue, buildSummary, describeFill } from "../src/summary.mjs";

const at = (iso) => new Date(iso).getTime();

test("regular closes on weekdays, none at weekends", () => {
  assert.equal(closeTime("SIX", at("2026-07-15T10:00:00Z")), at("2026-07-15T15:30:00Z"), "17:30 CEST");
  assert.equal(closeTime("US", at("2026-01-14T15:00:00Z")), at("2026-01-14T21:00:00Z"), "16:00 EST");
  assert.equal(closeTime("US", at("2026-07-18T15:00:00Z")), null, "Saturday");
});

test("IBKR hours: early close and holidays", () => {
  const hours = { sessions: [{ start: at("2026-12-24T14:30:00Z"), end: at("2026-12-24T18:00:00Z") }], closedDays: ["2026-12-25"] };
  assert.equal(closeTime("US", at("2026-12-24T15:00:00Z"), hours), at("2026-12-24T18:00:00Z"));
  assert.equal(closeTime("US", at("2026-12-25T15:00:00Z"), hours), null);
});

test("summary is due after the last followed market closes, once a day", () => {
  const keys = ["SIX", "US"];
  assert.equal(summaryDue(at("2026-07-15T16:00:00Z"), keys, {}, null), false, "SIX closed, US still open");
  assert.equal(summaryDue(at("2026-07-15T20:06:00Z"), keys, {}, null), true, "after 16:00 New York + grace");
  const sentDay = (() => { const d = new Date(at("2026-07-15T20:06:00Z")); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
  assert.equal(summaryDue(at("2026-07-15T20:30:00Z"), keys, {}, sentDay), false, "already sent today");
  assert.equal(summaryDue(at("2026-07-18T20:30:00Z"), keys, {}, null), false, "weekend");
});

test("summary text: account first, then best and worst", () => {
  const s = buildSummary({
    accounts: [{ currency: "USD", netLiquidation: 50_000, dailyPnL: -250 }],
    stocks: [{ symbol: "AAPL", dayChange: 1.2 }, { symbol: "MSFT", dayChange: -2 }, { symbol: "X", dayChange: null }],
  });
  assert.equal(s.title, "Portfolio -0.50% today");
  assert.equal(s.body, "-250.00 USD\nBest AAPL +1.20% · Worst MSFT -2.00%");
  assert.equal(buildSummary({}), null);
  assert.deepEqual(describeFill({ side: "sell", shares: 50, symbol: "UBSG", price: 26.9, currency: "CHF" }), { title: "Sold 50 UBSG", body: "Filled at 26.90 CHF." });
});
