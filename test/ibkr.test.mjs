import { test } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { EventName, IBApiTickType as TickType } from "@stoqey/ib";
import IbkrFeed from "../src/feeds/ibkr.mjs";

/** Records calls and lets the test play the part of TWS. */
class FakeTws extends EventEmitter {
  static instances = [];
  constructor(options) {
    super();
    this.options = options;
    this.calls = [];
    FakeTws.instances.push(this);
  }
  connect(clientId) { this.calls.push(["connect", clientId]); }
  disconnect() { this.calls.push(["disconnect"]); }
  reqMarketDataType(type) { this.calls.push(["reqMarketDataType", type]); }
  reqMktData(reqId, contract) { this.calls.push(["reqMktData", reqId, contract.symbol ?? `conId:${contract.conId}`]); }
  reqPositions() { this.calls.push(["reqPositions"]); }
  reqHistoricalData(reqId, contract, end, duration, barSize) {
    this.calls.push(["reqHistoricalData", reqId, contract.symbol, duration, barSize]);
  }
  cancelHistoricalData(reqId) { this.calls.push(["cancelHistoricalData", reqId]); }
  cancelMktData(reqId) { this.calls.push(["cancelMktData", reqId]); }
  ready() { this.emit(EventName.nextValidId, 1); }
}

function makeFeed(symbols, t) {
  FakeTws.instances = [];
  const feed = new IbkrFeed({ host: "127.0.0.1", port: 4002, clientId: 5 }, symbols, { IBApi: FakeTws, flushInterval: 10 });
  t.after(() => feed.close());
  const states = [];
  feed.on("status", (s) => states.push(s));
  feed.connect();
  return { feed, tws: FakeTws.instances[0], states };
}

test("connects with the configured host, port and client ID", (t) => {
  const { tws, states } = makeFeed(["AAPL"], t);
  assert.deepEqual(tws.options, { host: "127.0.0.1", port: 4002 });
  assert.deepEqual(tws.calls[0], ["connect", 5]);
  assert.deepEqual(states, ["connecting"]);
});

test("requests delayed fallback and every symbol once TWS is ready", (t) => {
  const { tws, states } = makeFeed(["AAPL", "SIX:NESN"], t);
  tws.ready();
  assert.deepEqual(tws.calls.slice(1), [
    ["reqMarketDataType", 3],
    ["reqMktData", 1, "AAPL"],
    ["reqMktData", 2, "NESN"],
    ["reqPositions"],
  ]);
  assert.equal(states.at(-1), "live");
});

test("emits last prices with currency and delayed flag", async (t) => {
  const { feed, tws } = makeFeed(["AAPL", "SIX:NESN"], t);
  tws.ready();
  tws.emit(EventName.tickPrice, 1, TickType.LAST, 230.5);
  tws.emit(EventName.tickPrice, 2, TickType.DELAYED_LAST, 81.2);
  tws.emit(EventName.tickPrice, 1, TickType.BID, 230.4); // ignored
  tws.emit(EventName.tickPrice, 1, TickType.LAST, -1); // "no data", ignored
  const [trades] = await once(feed, "trades");
  const bySymbol = Object.fromEntries(trades.map((tr) => [tr.symbol, tr]));
  assert.equal(bySymbol.AAPL.price, 230.5);
  assert.equal(bySymbol.AAPL.currency, "USD");
  assert.equal(bySymbol.AAPL.delayed, false);
  assert.equal(bySymbol["SIX:NESN"].currency, "CHF");
  assert.equal(bySymbol["SIX:NESN"].delayed, true);
});

test("uses the previous close only until a trade arrives", async (t) => {
  const { feed, tws } = makeFeed(["AAPL"], t);
  tws.ready();
  tws.emit(EventName.tickPrice, 1, TickType.CLOSE, 228);
  let [trades] = await once(feed, "trades");
  assert.equal(trades[0].isClose, true);
  tws.emit(EventName.tickPrice, 1, TickType.LAST, 231);
  tws.emit(EventName.tickPrice, 1, TickType.CLOSE, 228);
  [trades] = await once(feed, "trades");
  assert.equal(trades[0].price, 231);
  assert.equal(trades[0].isClose, false);
});

test("adding and removing symbols requests and cancels market data", (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  feed.subscribe("MSFT");
  feed.unsubscribe("MSFT");
  assert.deepEqual(tws.calls.slice(-2), [["reqMktData", 1, "MSFT"], ["cancelMktData", 1]]);
});

test("unknown symbols and missing permissions are reported per symbol", (t) => {
  const { feed, tws } = makeFeed(["ZZZZ", "SIX:NESN", "BINANCE:BTCUSDT"], t);
  const errors = [];
  feed.on("symbol-error", (e) => errors.push(e));
  tws.ready();
  tws.emit(EventName.error, new Error("No security definition"), 200, 1);
  tws.emit(EventName.error, new Error("Not subscribed"), 354, 2);
  assert.deepEqual(errors.map((e) => e.symbol), ["BINANCE:BTCUSDT", "ZZZZ", "SIX:NESN"]);
});

test("reports a missing gateway and retries", (t) => {
  const { feed, tws, states } = makeFeed(["AAPL"], t);
  tws.emit(EventName.error, new Error("Couldn't connect to TWS"), 502, -1);
  assert.equal(states.at(-1), "no-gateway");
  assert.ok(feed.reconnectTimer, "a reconnect is scheduled");
  assert.ok(tws.calls.some(([name]) => name === "disconnect"));
});

test("a clashing client ID stops retrying", (t) => {
  const { feed, tws, states } = makeFeed(["AAPL"], t);
  tws.emit(EventName.error, new Error("client id in use"), 326, -1);
  assert.equal(states.at(-1), "client-id-in-use");
  assert.equal(feed.ib, null);
});

test("informational notices don't change the status", (t) => {
  const { tws, states } = makeFeed(["AAPL"], t);
  tws.ready();
  tws.emit(EventName.error, new Error("Market data farm connection is OK"), 2104, -1);
  tws.emit(EventName.error, new Error("Displaying delayed data"), 10167, 1);
  assert.equal(states.at(-1), "live");
});

test("the close tick becomes the previous close", async (t) => {
  const { feed, tws } = makeFeed(["AAPL"], t);
  tws.ready();
  const reference = once(feed, "reference");
  tws.emit(EventName.tickPrice, 1, TickType.CLOSE, 228);
  assert.deepEqual((await reference)[0], { symbol: "AAPL", prevClose: 228 });
});

test("positions are listed with live prices", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const aapl = { conId: 265598, symbol: "AAPL", localSymbol: "AAPL", secType: "STK", currency: "USD", exchange: "", multiplier: 0 };
  const nesn = { conId: 38709, symbol: "NESN", localSymbol: "NESN", secType: "STK", currency: "CHF", exchange: "EBS" };
  tws.emit(EventName.position, "U123", aapl, 10, 150);
  tws.emit(EventName.position, "U123", nesn, 20, 90);
  tws.emit(EventName.positionEnd);
  assert.deepEqual(tws.calls.filter(([n]) => n === "reqMktData"), [
    ["reqMktData", 1_000_000, "conId:265598"],
    ["reqMktData", 1_000_001, "conId:38709"],
  ]);

  tws.emit(EventName.tickPrice, 1_000_000, TickType.LAST, 170);
  tws.emit(EventName.tickPrice, 1_000_001, TickType.DELAYED_LAST, 85);
  const [positions] = await once(feed, "portfolio");
  const bySymbol = Object.fromEntries(positions.map((p) => [p.symbol, p]));
  assert.equal(bySymbol.AAPL.price, 170);
  assert.equal(bySymbol.AAPL.quantity, 10);
  assert.equal(bySymbol.AAPL.multiplier, 1);
  assert.equal(bySymbol.NESN.delayed, true);
  assert.equal(bySymbol.NESN.currency, "CHF");
});

test("a closed position is removed and its prices cancelled", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const c = { conId: 1, symbol: "X", secType: "STK", currency: "USD" };
  tws.emit(EventName.position, "U1", c, 5, 10);
  tws.emit(EventName.position, "U1", c, 0, 0);
  const portfolio = once(feed, "portfolio"); // positionEnd emits synchronously
  tws.emit(EventName.positionEnd);
  const [positions] = await portfolio;
  assert.deepEqual(positions, []);
  assert.deepEqual(tws.calls.at(-1), ["cancelMktData", 1_000_000]);
});

test("the feed never sends orders", () => {
  const source = readFileSync(new URL("../src/feeds/ibkr.mjs", import.meta.url), "utf8");
  for (const call of ["placeOrder", "cancelOrder", "reqGlobalCancel", "exerciseOptions"]) {
    assert.ok(!source.includes(call), `${call} must not be used`);
  }
});

test("history: bars arrive one by one, then 'finished'", async (t) => {
  const { feed, tws } = makeFeed(["SIX:NESN"], t);
  tws.ready();
  const pending = feed.getHistory("SIX:NESN", "6M");
  assert.deepEqual(tws.calls.at(-1), ["reqHistoricalData", 2_000_000, "NESN", "6 M", "1 day"]);
  tws.emit(EventName.historicalData, 2_000_000, "20261218", 80, 81, 79, 80.5, 1000, 10, 80.2);
  tws.emit(EventName.historicalData, 2_000_000, "20261217", 79, 80, 78, 79.5, 1000, 10, 79.2);
  tws.emit(EventName.historicalData, 2_000_000, "finished-20260621-20261221", -1, -1, -1, -1, -1, -1, -1);
  const bars = await pending;
  assert.deepEqual(bars.map((b) => b.c), [79.5, 80.5], "sorted oldest first");
});

test("history: TWS errors become readable messages", async (t) => {
  const { feed, tws } = makeFeed(["AAPL"], t);
  tws.ready();
  const paced = feed.getHistory("AAPL", "1D");
  tws.emit(EventName.error, new Error("Historical Market Data Service error message:Max rate of messages per second has been exceeded: pacing violation"), 162, 2_000_000);
  await assert.rejects(paced, /Try again in a minute/);

  const noPerm = feed.getHistory("AAPL", "1Y");
  tws.emit(EventName.error, new Error("Historical Market Data Service error message:No market data permissions for NASDAQ STK"), 162, 2_000_001);
  await assert.rejects(noPerm, /no market data permissions/);

  const empty = feed.getHistory("AAPL", "1W");
  tws.emit(EventName.error, new Error("Historical Market Data Service error message:HMDS query returned no data"), 162, 2_000_002);
  assert.deepEqual(await empty, []);
});

test("history: fails fast when not connected, and on disconnect", async (t) => {
  const { feed, tws } = makeFeed(["AAPL"], t);
  await assert.rejects(feed.getHistory("AAPL", "1D"), /Not connected/);
  tws.ready();
  const pending = feed.getHistory("AAPL", "1D");
  tws.emit(EventName.disconnected);
  await assert.rejects(pending, /Lost the connection/);
});
