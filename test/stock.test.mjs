import { test } from "node:test";
import assert from "node:assert/strict";
import Stock from "../src/stock.mjs";
import { SYMBOL_PATTERN, normalizeSymbol, toIbkrContract, fromIbkrContract } from "../src/symbol.mjs";

test("session change is measured from the first price seen", () => {
  const stock = new Stock("AAPL", { price: 180 });
  assert.equal(stock.sessionChange, null);
  stock.update({ price: 200, time: 1 });
  stock.update({ price: 210, time: 2 });
  assert.equal(stock.price, 210);
  assert.equal(stock.updatedAt, 2);
  assert.equal(stock.sessionChange.toFixed(2), "5.00");
});

test("price history is capped", () => {
  const stock = new Stock("AAPL");
  for (let i = 0; i < 100; i++) stock.update({ price: i });
  assert.equal(stock.history.length, 60);
  assert.equal(stock.history.at(-1), 99);
});

test("only symbol, price, time, currency and alert are stored", () => {
  const stock = new Stock("MSFT");
  stock.update({ price: 400, time: 5, currency: "USD", delayed: true });
  assert.deepEqual(stock.toStored(), { symbol: "MSFT", price: 400, updatedAt: 5, currency: "USD", alert: null });
});

test("symbols are normalized and validated", () => {
  assert.equal(normalizeSymbol("  six: nesn "), "SIX:NESN");
  for (const ok of ["AAPL", "BRK.B", "BINANCE:BTCUSDT", "RDS-A", "SIX:NESN", "TSE:7203"]) assert.ok(SYMBOL_PATTERN.test(ok), ok);
  for (const bad of ["", "<img src=x>", "-AAPL", ":AAPL", "SIX:", "X".repeat(21)]) assert.ok(!SYMBOL_PATTERN.test(bad), bad);
});

test("symbols map to IBKR contracts", () => {
  assert.deepEqual(toIbkrContract("AAPL"), { symbol: "AAPL", secType: "STK", exchange: "SMART", currency: "USD" });
  assert.equal(toIbkrContract("BRK.B").symbol, "BRK B");
  assert.deepEqual(toIbkrContract("SIX:NESN"), {
    symbol: "NESN", secType: "STK", exchange: "SMART", primaryExch: "EBS", currency: "CHF",
  });
  assert.equal(toIbkrContract("XETRA:SAP").primaryExch, "IBIS");
  assert.equal(toIbkrContract("BINANCE:BTCUSDT"), null);
  assert.deepEqual(toIbkrContract("HKEX:700"), {
    symbol: "700", secType: "STK", exchange: "SMART", primaryExch: "SEHK", currency: "HKD",
  });
});

test("IBKR contracts map back to symbols", () => {
  assert.equal(fromIbkrContract({ symbol: "AAPL", primaryExch: "NASDAQ", currency: "USD" }), "AAPL");
  assert.equal(fromIbkrContract({ symbol: "BRK B", primaryExch: "NYSE", currency: "USD" }), "BRK.B");
  assert.equal(fromIbkrContract({ symbol: "NESN", primaryExch: "EBS", currency: "CHF" }), "SIX:NESN");
  assert.equal(fromIbkrContract({ symbol: "SHOP", primaryExch: "TSE", currency: "CAD" }), "TSX:SHOP");
  assert.equal(fromIbkrContract({ symbol: "NSRGY", primaryExch: "PINK", currency: "USD" }), null);
  // Round trip for other markets (US contracts are routed SMART without a listing exchange).
  for (const symbol of ["SIX:NESN", "XETRA:SAP", "TSE:7203", "ASX:BHP", "AMS:ASML", "HKEX:700"]) {
    const c = toIbkrContract(symbol);
    assert.equal(fromIbkrContract(c), symbol, symbol);
  }
});

test("day change is measured against the previous close", () => {
  const stock = new Stock("AAPL");
  stock.update({ price: 110 });
  assert.equal(stock.dayChange, null);
  stock.setPrevClose(100);
  assert.equal(stock.dayChange.toFixed(2), "10.00");
  stock.setPrevClose(-1); // ignored
  assert.equal(stock.prevClose, 100);
});

test("an alert fires once per crossing", () => {
  const stock = new Stock("AAPL");
  stock.setAlert({ above: 200, below: 150 });
  assert.deepEqual(stock.update({ price: 180 }), []);
  assert.deepEqual(stock.update({ price: 201 }), [{ kind: "above", threshold: 200 }]);
  assert.deepEqual(stock.update({ price: 205 }), [], "still above: no repeat");
  assert.deepEqual(stock.update({ price: 190 }), []);
  assert.deepEqual(stock.update({ price: 200 }), [{ kind: "above", threshold: 200 }], "crossed again");
  assert.deepEqual(stock.update({ price: 149 }), [{ kind: "below", threshold: 150 }]);
});

test("closing prices never trigger alerts", () => {
  const stock = new Stock("AAPL");
  stock.setAlert({ above: 100 });
  assert.deepEqual(stock.update({ price: 120, isClose: true }), []);
  assert.deepEqual(stock.update({ price: 121 }), [{ kind: "above", threshold: 100 }]);
});

test("alerts are validated and saved", () => {
  const stock = new Stock("AAPL");
  stock.setAlert({ above: "", below: "" });
  assert.equal(stock.alert, null);
  stock.setAlert({ above: -5 });
  assert.equal(stock.alert, null);
  stock.setAlert({ below: "99.5" });
  assert.deepEqual(stock.toStored().alert, { above: null, below: 99.5, move: null, extremes: false });
  assert.deepEqual(new Stock("AAPL", { alert: { above: 300 } }).alert, { above: 300, below: null, move: null, extremes: false });
});

import { niceCompanyName } from "../src/symbol.mjs";

test("company names from IBKR read normally", () => {
  assert.equal(niceCompanyName("APPLE INC"), "Apple Inc");
  assert.equal(niceCompanyName("NESTLE SA-REG"), "Nestle SA-Reg");
  assert.equal(niceCompanyName("UBS GROUP AG-REG"), "UBS Group AG-Reg");
  assert.equal(niceCompanyName("Meta Platforms Inc-Class A"), "Meta Platforms Inc-Class A");
  assert.equal(niceCompanyName(""), null);
});

test("a day-move alert fires once each way past the threshold", () => {
  const stock = new Stock("AAPL", { alert: { move: 3 } });
  stock.setPrevClose(100);
  assert.deepEqual(stock.update({ price: 102 }), []);
  assert.deepEqual(stock.update({ price: 96.5 }), [{ kind: "move", threshold: 3 }]);
  assert.deepEqual(stock.update({ price: 96 }), [], "still past it: no repeat");
  assert.deepEqual(stock.update({ price: 99 }), []);
  assert.deepEqual(stock.update({ price: 103.5 }), [{ kind: "move", threshold: 3 }]);
});

test("52-week high and low alerts use IBKR's range", () => {
  const stock = new Stock("AAPL", { alert: { extremes: true } });
  stock.details = { high52: 250, low52: 160 };
  assert.deepEqual(stock.update({ price: 240 }), []);
  assert.deepEqual(stock.update({ price: 251 }), [{ kind: "high52", threshold: 250 }]);
  assert.deepEqual(stock.update({ price: 159 }), [{ kind: "low52", threshold: 160 }]);
});
