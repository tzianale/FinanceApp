import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseExecTime, executionView, buildTrades, orderView, describeOrderType, describeOrderStatus,
} from "../src/activity.mjs";

test("execution times with a zone are converted to UTC", () => {
  assert.equal(parseExecTime("20261221 14:32:10 US/Eastern"), Date.UTC(2026, 11, 21, 19, 32, 10));
  assert.equal(parseExecTime("20260715 09:00:00 Europe/Zurich"), Date.UTC(2026, 6, 15, 7, 0, 0), "summer time");
});

test("execution times without a zone are local", () => {
  assert.equal(parseExecTime("20261221  14:32:10"), new Date(2026, 11, 21, 14, 32, 10).getTime());
  assert.equal(parseExecTime("20261221-14:32:10"), new Date(2026, 11, 21, 14, 32, 10).getTime());
  assert.equal(parseExecTime("garbage"), null);
});

const contract = { symbol: "AAPL", localSymbol: "AAPL", secType: "STK", currency: "USD" };
const exec = (execId, permId, shares, price, time, side = "BOT") =>
  executionView(contract, { execId, permId, shares, price, time, side, acctNumber: "DU1" });

test("partial fills of one order become one trade with an average price", () => {
  const trades = buildTrades(
    [exec("e1", 7, 10, 230, "20261221 15:00:00 UTC"), exec("e2", 7, 30, 231, "20261221 15:00:05 UTC")],
    new Map([
      ["e1", { commission: 0.35, currency: "USD", realizedPNL: Number.MAX_VALUE }],
      ["e2", { commission: 0.65, currency: "USD", realizedPNL: Number.MAX_VALUE }],
    ])
  );
  assert.equal(trades.length, 1);
  const [t] = trades;
  assert.equal(t.side, "buy");
  assert.equal(t.shares, 40);
  assert.equal(t.price, 230.75);
  assert.equal(t.fills, 2);
  assert.ok(Math.abs(t.commission - 1) < 1e-9);
  assert.equal(t.realizedPnL, null, "no realized P/L on a buy");
  assert.equal(t.time, Date.UTC(2026, 11, 21, 15, 0, 5));
});

test("trades are newest first and keep realized P/L on sells", () => {
  const trades = buildTrades(
    [exec("a", 1, 5, 200, "20261220 15:00:00 UTC"), exec("b", 2, 5, 240, "20261221 15:00:00 UTC", "SLD")],
    new Map([["b", { commission: 1, currency: "USD", realizedPNL: 180.5 }]])
  );
  assert.deepEqual(trades.map((t) => t.side), ["sell", "buy"]);
  assert.equal(trades[0].realizedPnL, 180.5);
  assert.equal(trades[1].commission, null, "commission not reported yet");
});

test("open orders: finished ones drop out, prices in words", () => {
  const view = orderView(contract, { permId: 9, orderId: 3, action: "BUY", totalQuantity: 5, orderType: "LMT", lmtPrice: 215, auxPrice: Number.MAX_VALUE, tif: "GTC", account: "DU1" }, { status: "Submitted" });
  assert.equal(view.key, "perm:9");
  assert.equal(view.side, "buy");
  assert.equal(view.stop, null);
  assert.equal(describeOrderType(view), "Limit 215.00");
  assert.equal(describeOrderStatus(view.status), "Working");
  assert.equal(orderView(contract, { action: "SELL" }, { status: "Filled" }), null);
  assert.equal(describeOrderType({ type: "STP LMT", stop: 110, limit: 109.5 }), "Stop 110.00, limit 109.50");
});
