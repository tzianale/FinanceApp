import { test } from "node:test";
import assert from "node:assert/strict";
import EventEmitter from "events";
import { BarBuilder, indicators, ema, rsi, vwap } from "../src/daytrader/indicators.mjs";
import { normalizeMandate, parseDecision, vetDecision } from "../src/daytrader/mandate.mjs";
import { rulesBrain, httpBrain } from "../src/daytrader/brains.mjs";
import DayTrader from "../src/daytrader/session.mjs";

test("bars from ticks, and indicators", () => {
  const b = new BarBuilder(5);
  const t0 = Date.UTC(2026, 11, 21, 15, 0);
  b.tick(t0, 100);
  b.tick(t0 + 60_000, 101);
  b.tick(t0 + 120_000, 99.5);
  b.tick(t0 + 300_000, 102);
  b.tick(t0 - 60_000, 50); // late tick for an earlier bar is ignored
  assert.deepEqual(b.bars.map((x) => [x.open, x.high, x.low, x.close]), [[100, 101, 99.5, 99.5], [102, 102, 102, 102]]);
  assert.equal(ema([1, 2, 3], 5), null);
  assert.equal(ema([2, 2, 2, 2, 2], 3), 2);
  assert.equal(rsi([1, 2, 3, 4, 5, 6], 3), 100);
  assert.equal(vwap([{ high: 11, low: 9, close: 10, volume: 1 }, { high: 21, low: 19, close: 20, volume: 3 }]), 17.5);
  const rising = Array.from({ length: 30 }, (_, i) => ({ time: t0 + i * 300_000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 10 }));
  const ind = indicators(rising, t0);
  assert.equal(ind.trend, "up");
  assert.ok(ind.aboveVwap);
  assert.equal(ind.dayOpen, 100);
});

test("mandate: watchlist only, local model address only", () => {
  const allowed = ["AAPL", "NVDA"];
  assert.match(normalizeMandate({ symbols: [] }, { allowedSymbols: allowed }).error, /at least one/);
  assert.match(normalizeMandate({ symbols: ["TSLA"] }, { allowedSymbols: allowed }).error, /TSLA isn't on your watchlist/);
  assert.match(normalizeMandate({ symbols: ["AAPL"], brain: "http", url: "https://example.com/decide" }, { allowedSymbols: allowed }).error, /on this computer/);
  const { mandate } = normalizeMandate({ symbols: ["aapl"], brain: "http", url: "http://127.0.0.1:8000/decide", intervalMin: 7, maxTradesPerDay: 0 }, { allowedSymbols: allowed });
  assert.deepEqual([mandate.symbols, mandate.intervalMin, mandate.maxTradesPerDay, mandate.url], [["AAPL"], 15, 1, "http://127.0.0.1:8000/decide"]);
});

test("risk gate: no shorting, position cap, trade count, limit near the price, no buys before the close", () => {
  const mandate = { maxPositionValue: 1000, maxTradesPerDay: 3 };
  const ctx = { price: 100, position: 0, tradesToday: 0, pending: false, closing: false, mandate };
  const d = (action, quantity, limitPrice) => parseDecision({ action, quantity, limitPrice, reason: "r" }).decision;
  assert.deepEqual(vetDecision(d("buy", 5, 100.1), ctx).order, { side: "buy", quantity: 5, limitPrice: 100.1 });
  const cut = vetDecision(d("buy", 50, 100), ctx);
  assert.equal(cut.order.quantity, 10);
  assert.ok(cut.cut);
  assert.match(vetDecision(d("buy", 1, 100), { ...ctx, position: 10 }).reason, /position limit/);
  assert.match(vetDecision(d("sell", 1, 100), ctx).reason, /doesn't short/);
  assert.equal(vetDecision(d("sell", 9, 99.9), { ...ctx, position: 4 }).order.quantity, 4);
  assert.match(vetDecision(d("buy", 1, 103), ctx).reason, /more than 1%/);
  assert.match(vetDecision(d("buy", 1, 100), { ...ctx, tradesToday: 3 }).reason, /all 3 trades/);
  assert.match(vetDecision(d("buy", 1, 100), { ...ctx, closing: true }).reason, /close to the market close/);
  assert.match(vetDecision(d("buy", 1, 100), { ...ctx, pending: true }).reason, /still working/);
  assert.match(parseDecision({ action: "short" }).error, /no valid action/);
  assert.match(parseDecision({ action: "buy", quantity: 1.5, limitPrice: 1 }).error, /whole number/);
});

/** A stand-in for StockManager: prices, history, and a book that fills at the limit. */
function fakeManager(prices) {
  const m = new EventEmitter();
  let n = 0;
  m.sent = [];
  m.cancelled = [];
  m.stocks = Object.entries(prices).map(([symbol, price]) => ({ symbol, price, currency: "USD" }));
  m.getStocks = () => m.stocks;
  m.getTrading = () => ({ supported: true, limits: { enabled: true }, account: { id: "DU1", paper: true } });
  m.getHistory = async () => ({ ok: true, bars: [] });
  m.baseCurrency = () => "USD";
  m.toBase = (v) => v;
  m.proposeOrder = async (source, input) => ({ ok: true, proposal: { id: `p${++n}`, source, ...input } });
  m.confirmProposal = async (id) => {
    m.sent.push(id);
    return { ok: true };
  };
  m.cancelProposal = async (id) => m.cancelled.push(id);
  m.fill = (id, filled, avgPrice, status = "filled") => m.emit("trading", { change: { proposal: { id, filled, avgPrice, status } } });
  m.setPrice = (symbol, price) => {
    m.stocks.find((s) => s.symbol === symbol).price = price;
    m.emit("updated", m.stocks);
  };
  return m;
}

function makeTrader(manager, decide, extra = {}) {
  const store = new Map();
  const storage = { getValue: (k, d) => store.get(k) ?? d, setValue: (k, v) => store.set(k, v) };
  let now = Date.UTC(2026, 11, 21, 17, 0);
  const trader = new DayTrader({
    manager, storage, marketHours: false, now: () => now, setTimer: () => 1, clearTimer: () => {},
    brainFor: () => ({ id: "test", name: "Test", decide }),
    ...extra,
  });
  trader.advance = (ms) => (now += ms);
  return trader;
}

test("DayTrader: sends what passes, tracks fills and P&L, holds are logged", async () => {
  const m = fakeManager({ AAPL: 100 });
  const answers = [
    { action: "buy", quantity: 5, limitPrice: 100, reason: "setup" },
    { action: "hold", reason: "wait" },
    { action: "sell", quantity: 5, limitPrice: 104, reason: "target" },
  ];
  const seen = [];
  const trader = makeTrader(m, async (snap) => (seen.push(snap), answers.shift()));
  assert.ok((await trader.start({ symbols: ["AAPL"], maxPositionValue: 1000, dailyLossStop: 100 })).ok);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(m.sent, ["p1"]);
  m.fill("p1", 5, 100);
  assert.equal(trader.state().stocks[0].shares, 5);

  trader.advance(60_000);
  await trader.runCycle();
  assert.equal(trader.state().log[0].kind, "hold");
  assert.equal(seen[1].position.shares, 5);

  m.setPrice("AAPL", 104);
  trader.advance(60_000);
  await trader.runCycle();
  assert.deepEqual(m.sent, ["p1", "p2"]);
  m.fill("p2", 5, 104);
  const s = trader.state();
  assert.equal(s.stocks[0].shares, 0);
  assert.equal(s.stocks[0].realized, 20);
  assert.equal(s.pnlBase, 20);
  assert.equal(s.tradesToday, 2);
  assert.equal(seen[0].version, 1);
  assert.ok("indicators" in seen[0] && "limits" in seen[0]);
});

test("DayTrader: the daily loss stop closes everything", async () => {
  const m = fakeManager({ AAPL: 100 });
  const trader = makeTrader(m, async () => ({ action: "buy", quantity: 10, limitPrice: 100, reason: "go" }));
  await trader.start({ symbols: ["AAPL"], maxPositionValue: 1000, dailyLossStop: 50 });
  await new Promise((r) => setImmediate(r));
  m.fill("p1", 10, 100);
  m.setPrice("AAPL", 94); // -60
  await new Promise((r) => setTimeout(r, 10));
  const s = trader.state();
  assert.equal(s.running, false);
  assert.match(s.stopReason, /Daily loss stop/);
  assert.deepEqual(m.sent, ["p1", "p2"], "a closing sell went out");
  assert.ok(s.review && s.review.orders === 2);
});

test("DayTrader: a brain that keeps failing pauses it without selling", async () => {
  const m = fakeManager({ AAPL: 100 });
  const trader = makeTrader(m, async () => {
    throw new Error("boom");
  });
  await trader.start({ symbols: ["AAPL"] });
  for (let i = 0; i < 3; i++) {
    trader.advance(60_000);
    await trader.runCycle();
  }
  assert.equal(trader.state().running, false);
  assert.match(trader.state().stopReason, /failed three times/);
  assert.deepEqual(m.sent, []);
});

test("DayTrader: refuses to start without trading on or on a live account", async () => {
  const m = fakeManager({ AAPL: 100 });
  m.getTrading = () => ({ supported: true, limits: { enabled: true }, account: { id: "U123", paper: false } });
  const trader = makeTrader(m, async () => ({ action: "hold" }));
  assert.match((await trader.start({ symbols: ["AAPL"] })).error, /only trades paper/);
});

test("brains: the rule set and a local model", async () => {
  const t0 = Date.UTC(2026, 11, 21, 15, 0);
  const bars = Array.from({ length: 30 }, (_, i) => ({ time: t0 + i * 300_000, open: 100 + i * 0.2, high: 100.4 + i * 0.2, low: 99.8 + i * 0.2, close: 100 + i * 0.2 + (i % 3 === 0 ? -0.3 : 0.1), volume: 10 }));
  const ind = indicators(bars, t0);
  const snap = { price: ind.last, indicators: ind, position: { shares: 0 }, limits: { maxPositionValue: 1000 } };
  const d = await rulesBrain.decide(snap);
  assert.ok(["buy", "hold"].includes(d.action));
  assert.ok(parseDecision(d).decision);

  let posted;
  const brain = httpBrain("http://127.0.0.1:9/decide", { fetchImpl: async (url, init) => ((posted = JSON.parse(init.body)), { ok: true, json: async () => ({ action: "hold", reason: "mine" }) }) });
  assert.deepEqual(await brain.decide({ symbol: "AAPL" }), { action: "hold", reason: "mine" });
  assert.equal(posted.symbol, "AAPL");
});
