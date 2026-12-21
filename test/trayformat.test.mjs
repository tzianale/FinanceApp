import { test } from "node:test";
import assert from "node:assert/strict";
import { stockLine, menuStockLines, tooltip, menuBarTitle } from "../src/trayformat.mjs";

const stock = (symbol, price, extra = {}) => ({
  symbol, price, currency: "USD", dayChange: null, sessionChange: null, ...extra,
});

test("a stock line shows price, currency and day change", () => {
  assert.equal(stockLine(stock("AAPL", 1231.5, { dayChange: 1.234 })), "AAPL  1,231.50 USD  +1.23%");
  assert.equal(stockLine(stock("MSFT", 400, { dayChange: -0.5 })), "MSFT  400.00 USD  -0.50%");
});

test("falls back to the session change, then to no change", () => {
  assert.equal(stockLine(stock("A", 10, { sessionChange: 2 })), "A  10.00 USD  +2.00%");
  assert.equal(stockLine(stock("A", 10)), "A  10.00 USD");
  assert.equal(stockLine(stock("A", null)), "A  –");
});

test("long watchlists are cut off with a count", () => {
  const many = Array.from({ length: 13 }, (_, i) => stock(`S${i}`, 1));
  const lines = menuStockLines(many);
  assert.equal(lines.length, 11);
  assert.equal(lines.at(-1), "3 more…");
});

test("the tooltip lists the status and the first stocks", () => {
  const text = tooltip([stock("AAPL", 1), stock("B", 2), stock("C", 3), stock("D", 4), stock("E", 5)], "Live prices");
  assert.deepEqual(text.split("\n").slice(0, 3), ["Finance App", "Live prices", "AAPL  1.00 USD"]);
  assert.ok(text.endsWith("and 1 more"));
});

test("the macOS menu bar title shows the first priced stock", () => {
  assert.equal(menuBarTitle([stock("X", null), stock("AAPL", 1, { dayChange: -1.5 })]), "AAPL -1.50%");
  assert.equal(menuBarTitle([]), "");
});
