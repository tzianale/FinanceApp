import { test } from "node:test";
import assert from "node:assert/strict";
import Stock from "../src/stock.mjs";
import { SYMBOL_PATTERN, normalizeSymbol, toIbkrContract } from "../src/symbol.mjs";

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

test("only symbol, price and time are stored", () => {
  const stock = new Stock("MSFT");
  stock.update({ price: 400, time: 5, currency: "USD", delayed: true });
  assert.deepEqual(stock.toStored(), { symbol: "MSFT", price: 400, updatedAt: 5, currency: "USD" });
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
});
