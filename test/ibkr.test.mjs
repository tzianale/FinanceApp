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
  reqAccountSummary(reqId, group, tags) { this.calls.push(["reqAccountSummary", reqId, group]); }
  reqPnL(reqId, account) { this.calls.push(["reqPnL", reqId, account]); }
  reqPnLSingle(reqId, account, model, conId) { this.calls.push(["reqPnLSingle", reqId, account, conId]); }
  cancelPnLSingle(reqId) { this.calls.push(["cancelPnLSingle", reqId]); }
  reqExecutions(reqId) { this.calls.push(["reqExecutions", reqId]); }
  reqAllOpenOrders() { this.calls.push(["reqAllOpenOrders"]); }
  reqContractDetails(reqId, contract) { this.calls.push(["reqContractDetails", reqId, contract.symbol ?? `conId:${contract.conId}`]); }
  reqScannerParameters() { this.calls.push(["reqScannerParameters"]); }
  reqScannerSubscription(reqId, sub) { this.calls.push(["reqScannerSubscription", reqId, sub.locationCode, sub.scanCode]); }
  cancelScannerSubscription(reqId) { this.calls.push(["cancelScannerSubscription", reqId]); }
  reqMatchingSymbols(reqId, pattern) { this.calls.push(["reqMatchingSymbols", reqId, pattern]); }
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
    ["reqContractDetails", 7_000_000, "AAPL"],
    ["reqMktData", 2, "NESN"],
    ["reqContractDetails", 7_000_001, "NESN"],
    ["reqPositions"],
    ["reqAccountSummary", 4_000_000, "All"],
    ["reqExecutions", 6_000_000],
    ["reqAllOpenOrders"],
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
  assert.deepEqual(tws.calls.slice(-3), [["reqMktData", 1, "MSFT"], ["reqContractDetails", 7_000_000, "MSFT"], ["cancelMktData", 1]]);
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
  assert.deepEqual(tws.calls.slice(-2), [["cancelMktData", 1_000_000], ["cancelPnLSingle", 5_000_000]]);
});

test("orders go out only through submitOrder, as limit orders", () => {
  const source = readFileSync(new URL("../src/feeds/ibkr.mjs", import.meta.url), "utf8");
  assert.equal(source.match(/\.placeOrder\(/g).length, 1, "one place that sends orders");
  assert.equal(source.match(/\.cancelOrder\(/g).length, 1);
  for (const call of ["reqGlobalCancel", "exerciseOptions", '"MKT"', "orderType: \"STP"]) {
    assert.ok(!source.includes(call), `${call} must not be used`);
  }
  const submit = source.slice(source.indexOf("async submitOrder("), source.indexOf("async cancelOrder("));
  assert.match(submit, /orderType: "LMT"/);
});

test("submitOrder sends a limit order and reports its status and errors", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.placeOrder = (id, contract, order) => tws.calls.push(["placeOrder", id, contract, order]);
  tws.cancelOrder = (id) => tws.calls.push(["cancelOrder", id]);
  await assert.rejects(feed.submitOrder({ symbol: "AAPL", side: "buy", quantity: 1, limitPrice: 1, tif: "DAY", account: "DU1" }), /Not connected/);
  tws.emit(EventName.nextValidId, 57);
  const id = await feed.submitOrder({ symbol: "SIX:NESN", side: "sell", quantity: 5, limitPrice: 80.5, tif: "GTC", account: "DU1", ref: "financeapp:abc" });
  assert.equal(id, 57);
  const [, , contract, order] = tws.calls.find((c) => c[0] === "placeOrder");
  assert.deepEqual(contract, { symbol: "NESN", secType: "STK", exchange: "SMART", primaryExch: "EBS", currency: "CHF" });
  assert.deepEqual(order, { action: "SELL", orderType: "LMT", totalQuantity: 5, lmtPrice: 80.5, tif: "GTC", account: "DU1", orderRef: "financeapp:abc", outsideRth: false, transmit: true });

  const statuses = [];
  const errors = [];
  feed.on("order-status", (s) => statuses.push(s));
  feed.on("order-error", (e) => errors.push(e));
  tws.emit(EventName.orderStatus, 57, "Submitted", 0, 5, 0, 999);
  tws.emit(EventName.orderStatus, 12, "Submitted", 0, 5, 0, 998); // not ours
  tws.emit(EventName.error, new Error("Order will be placed when the market opens"), 399, 57);
  tws.emit(EventName.error, new Error("The API interface is currently in Read-Only mode."), 321, 57);
  assert.deepEqual(statuses, [{ orderId: 57, status: "Submitted", filled: 0, avgPrice: 0 }]);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Read-Only API mode/);

  await feed.cancelOrder(57);
  assert.deepEqual(tws.calls.at(-1), ["cancelOrder", 57]);
  await assert.rejects(feed.cancelOrder(12), /didn't send/);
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

test("search maps IBKR results to symbols and skips what the app can't show", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const pending = feed.searchSymbols("nestle");
  assert.deepEqual(tws.calls.at(-1), ["reqMatchingSymbols", 3_000_000, "nestle"]);
  tws.emit(EventName.symbolSamples, 3_000_000, [
    { contract: { conId: 1, symbol: "NESN", secType: "STK", primaryExch: "EBS", currency: "CHF", description: "NESTLE SA-REG" } },
    { contract: { conId: 2, symbol: "NSRGY", secType: "STK", primaryExch: "PINK", currency: "USD", description: "NESTLE SA-SPONS ADR" } },
    { contract: { conId: 3, symbol: "NESN", secType: "STK", primaryExch: "LSEIOB1", currency: "USD" } },
    { contract: { conId: 4, symbol: "NESM", secType: "IND", primaryExch: "EBS", currency: "CHF" } },
    { contract: { conId: 5, symbol: "BRK B", secType: "STK", primaryExch: "NYSE", currency: "USD", description: "BERKSHIRE HATH-CL B" } },
  ]);
  const results = await pending;
  assert.deepEqual(results.map((r) => r.symbol), ["SIX:NESN", "BRK.B"]);
  assert.equal(results[0].name, "NESTLE SA-REG");
  assert.equal(results[0].market, "SIX Swiss Exchange");
  assert.equal(results[1].ticker, "BRK.B");
});

test("searches are spaced at least a second apart", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const first = feed.searchSymbols("a");
  tws.emit(EventName.symbolSamples, 3_000_000, []);
  await first;
  const started = Date.now();
  const second = feed.searchSymbols("ap");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(tws.calls.filter(([n]) => n === "reqMatchingSymbols").length, 1, "second search waits");
  await new Promise((r) => setTimeout(r, 1000));
  tws.emit(EventName.symbolSamples, 3_000_001, []);
  await second;
  assert.ok(Date.now() - started >= 900);
});

test("search fails clearly when TWS isn't connected", async (t) => {
  const { feed } = makeFeed([], t);
  await assert.rejects(feed.searchSymbols("aapl"), /Connect to TWS/);
});

test("quote details: bid/ask, ranges and dividends", async (t) => {
  const { feed, tws } = makeFeed(["AAPL"], t);
  tws.ready();
  tws.emit(EventName.tickPrice, 1, TickType.DELAYED_BID, 230.1);
  tws.emit(EventName.tickPrice, 1, TickType.ASK, 230.3);
  tws.emit(EventName.tickPrice, 1, TickType.HIGH_52_WEEK, 260);
  tws.emit(EventName.tickPrice, 1, TickType.LOW_52_WEEK, 165);
  tws.emit(EventName.tickString, 1, TickType.IB_DIVIDENDS, "0.96,1.04,20270212,0.26");
  const [details] = await once(feed, "details");
  assert.equal(details.AAPL.bid, 230.1);
  assert.equal(details.AAPL.ask, 230.3);
  assert.equal(details.AAPL.high52, 260);
  assert.deepEqual(details.AAPL.dividends, { past12: 0.96, next12: 1.04, nextDate: Date.UTC(2027, 1, 12, 12), nextAmount: 0.26 });
});

test("account summary and daily P&L per account", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.emit(EventName.managedAccounts, "DU111,DU222");
  assert.deepEqual(tws.calls.filter(([n]) => n === "reqPnL"), [["reqPnL", 4_000_001, "DU111"], ["reqPnL", 4_000_002, "DU222"]]);
  tws.ready();
  tws.emit(EventName.accountSummary, 4_000_000, "DU111", "NetLiquidation", "125000.50", "CHF");
  tws.emit(EventName.accountSummary, 4_000_000, "DU111", "TotalCashValue", "20000", "CHF");
  tws.emit(EventName.accountSummary, 4_000_000, "DU111", "SomethingElse", "1", "CHF");
  tws.emit(EventName.pnl, 4_000_001, -312.4, 1500, Number.MAX_VALUE);
  const [accounts] = await once(feed, "account");
  const a = accounts.find((x) => x.id === "DU111");
  assert.equal(a.netLiquidation, 125000.5);
  assert.equal(a.cash, 20000);
  assert.equal(a.currency, "CHF");
  assert.equal(a.dailyPnL, -312.4);
  assert.equal(a.realizedPnL, null, "sentinel value means unknown");
  assert.ok(!("SomethingElse" in a));
});

test("cash and exchange rate per currency from the ledger", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  tws.emit(EventName.accountSummary, 4_000_000, "DU1", "NetLiquidation", "50000", "CHF");
  tws.emit(EventName.accountSummary, 4_000_000, "DU1", "CashBalance", "1200.5", "USD");
  tws.emit(EventName.accountSummary, 4_000_000, "DU1", "CashBalance", "800", "CHF");
  tws.emit(EventName.accountSummary, 4_000_000, "DU1", "CashBalance", "1874.95", "BASE");
  tws.emit(EventName.accountSummary, 4_000_000, "DU1", "ExchangeRate", "0.8912", "USD");
  const [accounts] = await once(feed, "account");
  const a = accounts.find((x) => x.id === "DU1");
  assert.equal(a.currency, "CHF", "ledger rows don't change the base currency");
  assert.deepEqual(a.cashByCurrency, { USD: 1200.5, CHF: 800 });
  assert.deepEqual(a.rates, { USD: 0.8912 });
});

test("daily P&L per position, cancelled when the position closes", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const contract = { conId: 265598, symbol: "AAPL", localSymbol: "AAPL", secType: "STK", currency: "USD", exchange: "NASDAQ" };
  tws.emit(EventName.position, "DU1", contract, 10, 150);
  const req = tws.calls.find(([n]) => n === "reqPnLSingle");
  assert.deepEqual(req, ["reqPnLSingle", 5_000_000, "DU1", 265598]);
  tws.emit(EventName.pnlSingle, 5_000_000, 10, 12.5, 300, Number.MAX_VALUE, 2312.5);
  const [positions] = await once(feed, "portfolio");
  assert.equal(positions[0].dailyPnL, 12.5);
  assert.equal(positions[0].pnlValue, 2312.5);
  tws.emit(EventName.position, "DU1", contract, 0, 150);
  assert.ok(tws.calls.some(([n, id]) => n === "cancelPnLSingle" && id === 5_000_000));
});

test("recent trades with commissions, and open orders", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const contract = { symbol: "NESN", localSymbol: "NESN", secType: "STK", currency: "CHF" };
  tws.emit(EventName.execDetails, 6_000_000, contract, { execId: "x1", permId: 5, time: "20261221 10:15:00 Europe/Zurich", side: "BOT", shares: 20, price: 80.1, acctNumber: "DU1" });
  tws.emit(EventName.commissionReport, { execId: "x1", commission: 5, currency: "CHF", realizedPNL: Number.MAX_VALUE });
  tws.emit(EventName.execDetailsEnd, 6_000_000);
  tws.emit(EventName.openOrder, 0, contract, { permId: 8, action: "SELL", totalQuantity: 20, orderType: "LMT", lmtPrice: 92, auxPrice: 0, tif: "GTC", account: "DU1" }, { status: "Submitted" });
  tws.emit(EventName.openOrderEnd);
  const [activity] = await once(feed, "activity");
  assert.equal(activity.trades.length, 1);
  assert.equal(activity.trades[0].commission, 5);
  assert.equal(activity.trades[0].time, Date.UTC(2026, 11, 21, 9, 15, 0));
  assert.equal(activity.orders.length, 1);
  assert.equal(activity.orders[0].side, "sell");

  // Filled: the order leaves the list.
  tws.emit(EventName.orderStatus, 0, "Filled", 20, 0, 92, 8);
  const [after] = await once(feed, "activity");
  assert.equal(after.orders.length, 0);
});

test("company name and trading hours from contract details", async (t) => {
  const { feed, tws } = makeFeed(["AAPL"], t);
  tws.ready();
  tws.emit(EventName.contractDetails, 7_000_000, {
    longName: "APPLE INC", industry: "Technology", category: "Computers", timeZoneId: "US/Eastern",
    liquidHours: "20261224:0930-20261224:1300;20261225:CLOSED",
  });
  tws.emit(EventName.contractDetails, 7_000_000, { longName: "SECOND LISTING" }); // ignored
  const [details] = await once(feed, "details");
  assert.equal(details.AAPL.company.name, "Apple Inc");
  assert.equal(details.AAPL.company.industry, "Technology");
  assert.deepEqual(details.AAPL.hours.closedDays, ["2026-12-25"]);
  assert.equal(details.AAPL.hours.sessions[0].end, Date.UTC(2026, 11, 24, 18, 0));
});

test("market scan: rows with names, prices and change", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const result = feed.scan("gainers", "SIX");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(tws.calls.at(-1), ["reqScannerParameters"]);
  tws.emit(EventName.scannerParameters, "<Location><displayName>SIX Swiss Exchange</displayName><locationCode>STK.EU.SWX</locationCode></Location>");
  await new Promise((r) => setImmediate(r));
  const sub = tws.calls.find(([n]) => n === "reqScannerSubscription");
  assert.equal(sub[2], "STK.EU.SWX", "location found by name");
  const reqId = sub[1];
  tws.emit(EventName.scannerData, reqId, 1, { contract: { conId: 22, symbol: "ROG", currency: "CHF" } });
  tws.emit(EventName.scannerData, reqId, 0, { contract: { conId: 11, symbol: "NESN", currency: "CHF" } });
  tws.emit(EventName.scannerDataEnd, reqId);
  await new Promise((r) => setImmediate(r));
  assert.ok(tws.calls.some(([n, id]) => n === "cancelScannerSubscription" && id === reqId));
  // Snapshots and names for both rows, in rank order: NESN first.
  const snaps = tws.calls.filter(([n, id]) => n === "reqMktData" && id >= 9_000_000).map(([, id]) => id);
  const names = tws.calls.filter(([n, id]) => n === "reqContractDetails" && id >= 7_500_000).map(([, id]) => id);
  assert.equal(snaps.length, 2);
  tws.emit(EventName.tickPrice, snaps[0], TickType.DELAYED_LAST, 82.5);
  tws.emit(EventName.tickPrice, snaps[0], TickType.DELAYED_CLOSE, 80);
  tws.emit(EventName.tickSnapshotEnd, snaps[0]);
  tws.emit(EventName.error, new Error("No market data"), 354, snaps[1]);
  tws.emit(EventName.contractDetails, names[0], { longName: "NESTLE SA-REG", industry: "Consumer, Non-cyclical" });
  tws.emit(EventName.contractDetailsEnd, names[0]);
  tws.emit(EventName.contractDetailsEnd, names[1]);
  const rows = await result;
  assert.equal(rows[0].symbol, "SIX:NESN");
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[0].name, "Nestle SA-Reg");
  assert.equal(rows[0].change, 3.125);
  assert.equal(rows[0].delayed, true);
  assert.equal(rows[1].symbol, "SIX:ROG");
  assert.equal(rows[1].price, null, "no data for this one");
});

test("scan errors explain missing market data", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.ready();
  const result = feed.scan("active", "US");
  await new Promise((r) => setImmediate(r));
  tws.emit(EventName.scannerParameters, "");
  await new Promise((r) => setImmediate(r));
  const sub = tws.calls.find(([n]) => n === "reqScannerSubscription");
  assert.equal(sub[2], "STK.US.MAJOR");
  tws.emit(EventName.error, new Error("Scanner subscription not permitted"), 162, sub[1]);
  await assert.rejects(result, /no market data for this market/);
});

test("option chain: strikes near the price, quotes and greeks, then the requests are cancelled", async (t) => {
  const { feed, tws } = makeFeed([], t);
  feed.optionQuoteMs = 30;
  tws.reqSecDefOptParams = (reqId, symbol, fut, secType, conId) => tws.calls.push(["reqSecDefOptParams", reqId, symbol, conId]);
  const mkt = [];
  tws.reqMktData = (reqId, contract, ticks) => {
    tws.calls.push(["reqMktData", reqId]);
    mkt.push({ reqId, contract, ticks });
  };
  tws.ready();
  const chain = feed.getOptionChain("AAPL", null, 231);
  await new Promise((r) => setImmediate(r));
  const [, detailsReq] = tws.calls.find((c) => c[0] === "reqContractDetails");
  tws.emit(EventName.contractDetails, detailsReq, { longName: "APPLE INC", contract: { conId: 265598 } });
  await new Promise((r) => setImmediate(r));
  const [, paramsReq, sym, conId] = tws.calls.find((c) => c[0] === "reqSecDefOptParams");
  assert.deepEqual([sym, conId], ["AAPL", 265598]);
  tws.emit(EventName.securityDefinitionOptionParameter, paramsReq, "CBOE", 265598, "AAPL", "100", ["20991224"], [230]);
  tws.emit(EventName.securityDefinitionOptionParameter, paramsReq, "SMART", 265598, "AAPL", "100", ["20201218", "20991224", "21000115"], [150, 220, 225, 230, 235, 240, 400]);
  tws.emit(EventName.securityDefinitionOptionParameterEnd, paramsReq);
  await new Promise((r) => setImmediate(r));

  const quotes = mkt.filter((m) => m.contract.secType === "OPT");
  assert.deepEqual([...new Set(quotes.map((q) => q.contract.strike))], [220, 225, 230, 235, 240], "far strikes dropped");
  assert.equal(quotes.length, 10);
  assert.ok(quotes.every((q) => q.contract.lastTradeDateOrContractMonth === "20991224" && q.contract.tradingClass === "AAPL"), "first future expiry");
  const stats = mkt.find((m) => m.contract.secType === "STK");
  assert.equal(stats.ticks, "100,101,104,106");

  const call230 = quotes.find((q) => q.contract.strike === 230 && q.contract.right === "C").reqId;
  tws.emit(EventName.tickPrice, call230, 66, 3.1); // delayed bid
  tws.emit(EventName.tickPrice, call230, 67, 3.3);
  tws.emit(EventName.tickSize, call230, 74, 1250);
  tws.emit(EventName.tickSize, call230, 27, 8800);
  tws.emit(EventName.tickOptionComputation, call230, 83, 0, 0.26, 0.52, 3.2, 0, 0.03, 0.12, -0.08, 231);
  tws.emit(EventName.tickSize, stats.reqId, 29, 51000);
  tws.emit(EventName.tickSize, stats.reqId, 30, 38000);
  tws.emit(EventName.tickGeneric, stats.reqId, 24, 0.27);

  const result = await chain;
  assert.equal(result.expiry, "20991224");
  assert.ok(result.delayed);
  assert.deepEqual(result.contracts.map((c) => `${c.strike}${c.right}`), ["230C"], "only contracts that got data");
  assert.deepEqual(
    { bid: result.contracts[0].bid, ask: result.contracts[0].ask, volume: result.contracts[0].volume, oi: result.contracts[0].openInterest, iv: result.contracts[0].iv, delta: result.contracts[0].delta },
    { bid: 3.1, ask: 3.3, volume: 1250, oi: 8800, iv: 0.26, delta: 0.52 }
  );
  assert.deepEqual(result.totals, { callVolume: 51000, putVolume: 38000, callOpenInterest: null, putOpenInterest: null });
  assert.equal(result.impliedVolatility, 0.27);
  const cancelled = tws.calls.filter((c) => c[0] === "cancelMktData").map((c) => c[1]);
  assert.equal(cancelled.length, 11, "every quote and the stats request are cancelled");
});

test("option orders: one leg as an option, a spread as a combo of both legs", async (t) => {
  const { feed, tws } = makeFeed([], t);
  tws.placeOrder = (id, contract, order) => tws.calls.push(["placeOrder", id, contract, order]);
  tws.emit(EventName.nextValidId, 300);
  const single = await feed.submitOrder({
    kind: "option", symbol: "AAPL", side: "sell", quantity: 1, limitPrice: 2.5, tif: "DAY", account: "DU1", ref: "r",
    legs: [{ action: "sell", right: "P", strike: 220, expiry: "20991224" }], multiplier: 100,
  });
  const [, , contract1, order1] = tws.calls.find((c) => c[0] === "placeOrder" && c[1] === single);
  assert.deepEqual(contract1, { symbol: "AAPL", secType: "OPT", exchange: "SMART", currency: "USD", lastTradeDateOrContractMonth: "20991224", strike: 220, right: "P", multiplier: "100" });
  assert.equal(order1.action, "SELL");
  assert.equal(order1.orderType, "LMT");

  const pending = feed.submitOrder({
    kind: "option", symbol: "AAPL", side: "buy", quantity: 2, limitPrice: 3.4, tif: "DAY", account: "DU1", ref: "r",
    legs: [{ action: "buy", right: "C", strike: 230, expiry: "20991224" }, { action: "sell", right: "C", strike: 240, expiry: "20991224" }], multiplier: 100,
  });
  await new Promise((r) => setImmediate(r));
  const lookups = tws.calls.filter((c) => c[0] === "reqContractDetails");
  assert.equal(lookups.length, 2, "both legs are looked up");
  tws.emit(EventName.contractDetails, lookups[0][1], { longName: "x", contract: { conId: 111 } });
  tws.emit(EventName.contractDetails, lookups[1][1], { longName: "x", contract: { conId: 222 } });
  const combo = await pending;
  const [, , contract2, order2] = tws.calls.find((c) => c[0] === "placeOrder" && c[1] === combo);
  assert.equal(contract2.secType, "BAG");
  assert.deepEqual(contract2.comboLegs, [
    { conId: 111, ratio: 1, action: "BUY", exchange: "SMART" },
    { conId: 222, ratio: 1, action: "SELL", exchange: "SMART" },
  ]);
  assert.deepEqual([order2.action, order2.totalQuantity, order2.lmtPrice], ["BUY", 2, 3.4]);
});

test("stocks without quotes get their price from the latest 5-minute bar", async (t) => {
  const { feed, tws } = makeFeed(["AAPL"], t);
  const trades = [];
  feed.on("trades", (batch) => trades.push(...batch));
  feed.quoteSilenceMs = 20;
  feed.getHistory = async () => [{ t: 1, o: 339, h: 341, l: 338, c: 340.48 }];
  tws.ready();
  for (let i = 0; i < 100 && !feed.barPrices.has("AAPL"); i++) await new Promise((r) => setTimeout(r, 20));
  feed.flush();
  const aapl = trades.find((x) => x.symbol === "AAPL");
  assert.equal(aapl?.price, 340.48);
  assert.equal(aapl.delayed, true);
});
