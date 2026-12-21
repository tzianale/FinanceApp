import { test } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "node:events";
import { once } from "node:events";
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
  reqMktData(reqId, contract) { this.calls.push(["reqMktData", reqId, contract.symbol]); }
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
