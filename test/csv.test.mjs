import { test } from "node:test";
import assert from "node:assert/strict";
import { toCsv, exportCsv } from "../src/csv.mjs";

test("quotes, formulas and numbers", () => {
  const csv = toCsv([{ a: 'He said "hi", ok', b: 1 / 3, c: "=HYPERLINK()" }, { a: null, b: NaN, c: "-5" }], [
    ["A", (r) => r.a], ["B", (r) => r.b], ["C", (r) => r.c],
  ]);
  assert.equal(csv, 'A,B,C\r\n"He said ""hi"", ok",0.333333,\'=HYPERLINK()\r\n,,\'-5\r\n');
});

test("exports name the file by kind and day, and skip empty lists", () => {
  const portfolio = {
    positions: [{ account: "U1", symbol: "AAPL", currency: "USD", quantity: 5, price: 200, marketValue: 1000 }],
    activity: { trades: [], orders: [] },
  };
  const out = exportCsv("positions", portfolio, new Date("2026-12-21T10:00:00Z"));
  assert.equal(out.filename, "financeapp-positions-2026-12-21.csv");
  assert.match(out.text, /^Account,Symbol,Name,Type,Currency,Quantity/);
  assert.match(out.text, /\r\nU1,AAPL,,,USD,5,,200,1000,/);
  assert.equal(exportCsv("trades", portfolio), null);
  assert.equal(exportCsv("../etc", portfolio), null);
});
