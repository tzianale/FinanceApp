import { test } from "node:test";
import assert from "node:assert/strict";
import { isPaperAccount, parseOrder, checkOrder, normalizeLimits, DEFAULT_LIMITS, parseOptionOrder, checkOptionOrder, optionRisk } from "../src/trading/guard.mjs";
import ProposalBook from "../src/trading/proposals.mjs";

const NOW = new Date("2026-12-21T15:00:00Z").getTime();
const limits = { ...DEFAULT_LIMITS, enabled: true };
const ctx = (over = {}) => ({
  limits,
  account: { id: "DU123456", currency: "USD", rates: { CHF: 1.12 } },
  price: { value: 230, currency: "USD", updatedAt: NOW - 1000 },
  held: 10,
  allowed: true,
  sentToday: 0,
  now: NOW,
  ...over,
});
const order = (over = {}) => parseOrder({ symbol: "AAPL", side: "buy", quantity: 4, limitPrice: 229.5, ...over }).order;

test("paper accounts", () => {
  assert.ok(isPaperAccount("DU1234567"));
  assert.ok(isPaperAccount("DEMO"));
  assert.ok(!isPaperAccount("U1234567"));
  assert.ok(!isPaperAccount(undefined));
});

test("orders are parsed strictly", () => {
  assert.deepEqual(order(), { symbol: "AAPL", side: "buy", quantity: 4, limitPrice: 229.5, tif: "DAY", reason: "" });
  assert.match(parseOrder({ symbol: "AAPL", side: "short", quantity: 1, limitPrice: 1 }).error, /buy or sell/);
  assert.match(parseOrder({ symbol: "AAPL", side: "buy", quantity: 1.5, limitPrice: 1 }).error, /whole number/);
  assert.match(parseOrder({ symbol: "AAPL", side: "buy", quantity: 1, limitPrice: -1 }).error, /above zero/);
  assert.match(parseOrder({ symbol: "AAPL; DROP", side: "buy", quantity: 1, limitPrice: 1 }).error, /symbol/);
  assert.match(parseOrder({ symbol: "AAPL", side: "buy", quantity: 1, limitPrice: 1, tif: "IOC" }).error, /DAY or GTC/);
});

test("a sound paper order passes; each limit can stop it", () => {
  assert.ok(checkOrder(order(), ctx()).ok);
  const failing = (o, c) => checkOrder(o, c).checks.filter((x) => !x.ok).map((x) => x.id);
  assert.deepEqual(failing(order(), ctx({ limits: { ...limits, enabled: false } })), ["enabled"]);
  assert.deepEqual(failing(order(), ctx({ account: { id: "U999", currency: "USD", rates: {} } })), ["paper"]);
  assert.deepEqual(failing(order(), ctx({ allowed: false })), ["listed"]);
  assert.deepEqual(failing(order({ side: "sell", quantity: 3 }), ctx({ held: 2 })), ["held"], "no short selling");
  assert.deepEqual(failing(order({ limitPrice: 250 }), ctx()), ["price"], "limit too far from the market");
  assert.deepEqual(failing(order(), ctx({ price: { value: 230, currency: "USD", updatedAt: NOW - 3_600_000 } })), ["price"], "stale price");
  assert.deepEqual(failing(order({ quantity: 5 }), ctx()), ["value"], "1147.50 USD > 1000");
  assert.deepEqual(failing(order(), ctx({ sentToday: 4500 })), ["day"]);
  assert.deepEqual(failing(order(), ctx({ price: { value: 230, currency: "JPY", updatedAt: NOW } })), ["value"], "no rate");
});

test("order value converts to the base currency", () => {
  const r = checkOrder(order({ symbol: "SIX:NESN", limitPrice: 80 }), ctx({ price: { value: 80.2, currency: "CHF", updatedAt: NOW } }));
  assert.equal(r.value, 320);
  assert.ok(Math.abs(r.valueBase - 358.4) < 1e-9);
});

test("limits from settings are cleaned", () => {
  assert.deepEqual(normalizeLimits({ maxOrderValue: "2500", maxDayValue: -1, maxPriceGap: 50, enabled: true }), {
    enabled: true, maxOrderValue: 2500, maxDayValue: 5000, maxPriceGap: 20,
  });
});

function makeBook({ broker = null, now = () => NOW, over = {} } = {}) {
  const store = new Map();
  const storage = { getValue: (k, d) => store.get(k) ?? d, setValue: (k, v) => store.set(k, structuredClone(v)) };
  const book = new ProposalBook({ storage, context: () => { const { sentToday, now: _n, ...rest } = ctx(over); return rest; }, broker: () => broker, now });
  return { book, store };
}

const fakeBroker = () => {
  const sent = [];
  return { sent, supportsOrders: true, submitOrder: async (o) => (sent.push(o), 42), cancelOrder: async (id) => sent.push(["cancel", id]) };
};

test("propose, confirm, fill: only confirm reaches the broker", async () => {
  const broker = fakeBroker();
  const { book } = makeBook({ broker });
  const { proposal } = await book.propose({ kind: "assistant", name: "Claude" }, { symbol: "AAPL", side: "buy", quantity: 4, limitPrice: 229.5, reason: "test" });
  assert.equal(proposal.status, "proposed");
  assert.equal(broker.sent.length, 0, "proposing sends nothing");

  const sent = await book.confirm(proposal.id);
  assert.ok(sent.ok);
  assert.deepEqual(broker.sent[0], { kind: "stock", symbol: "AAPL", side: "buy", quantity: 4, limitPrice: 229.5, tif: "DAY", legs: null, multiplier: null, account: "DU123456", ref: `financeapp:${proposal.id.slice(0, 8)}` });
  assert.equal(book.get(proposal.id).status, "sending");
  assert.equal((await book.confirm(proposal.id)).ok, false, "can't be sent twice");

  book.update({ orderId: 42, status: "Submitted", filled: 0 });
  assert.equal(book.get(proposal.id).status, "working");
  book.update({ orderId: 42, status: "Filled", filled: 4, avgPrice: 229.4 });
  const done = book.get(proposal.id);
  assert.equal(done.status, "filled");
  assert.equal(done.avgPrice, 229.4);
  assert.deepEqual(done.history.map((h) => h.status), ["proposed", "sending", "working", "filled"]);
  assert.ok(Math.abs(book.sentToday() - 918) < 1e-9);
});

test("checks run again at confirm, and the daily limit counts sent orders", async () => {
  const broker = fakeBroker();
  const { book } = makeBook({ broker });
  const a = (await book.propose({ kind: "assistant", name: "Claude" }, { symbol: "AAPL", side: "buy", quantity: 4, limitPrice: 229.5 })).proposal;
  const b = (await book.propose({ kind: "assistant", name: "Claude" }, { symbol: "AAPL", side: "buy", quantity: 4, limitPrice: 229.5 })).proposal;
  for (let i = 0; i < 5; i++) {
    const p = (await book.propose({ kind: "assistant", name: "Claude" }, { symbol: "AAPL", side: "buy", quantity: 4, limitPrice: 229.5 })).proposal;
    await book.confirm(p.id);
  }
  // 5 × 918 = 4590 sent; one more would pass 5000.
  const late = await book.confirm(a.id);
  assert.equal(late.ok, false);
  assert.ok(late.problems.some((t) => /per day/.test(t)));
  assert.equal(book.get(a.id).status, "proposed", "still waiting, not sent");
  assert.ok(book.decline(b.id).ok);
  assert.equal(book.get(b.id).status, "declined");
});

test("failing proposals aren't kept; old ones expire; errors and cancels", async () => {
  let t = NOW;
  const broker = fakeBroker();
  const { book } = makeBook({ broker, now: () => t });
  const bad = await book.propose({ kind: "bot", name: "My bot" }, { symbol: "AAPL", side: "buy", quantity: 100, limitPrice: 229.5 });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => /per order/.test(p)));
  assert.equal(book.all().length, 0);

  const p = (await book.propose({ kind: "bot", name: "My bot" }, { symbol: "AAPL", side: "buy", quantity: 1, limitPrice: 229.5 })).proposal;
  t += 16 * 60_000;
  assert.equal(book.all()[0].status, "expired");
  assert.equal((await book.confirm(p.id)).ok, false);

  t = NOW;
  const q = (await book.propose({ kind: "bot", name: "My bot" }, { symbol: "AAPL", side: "buy", quantity: 1, limitPrice: 229.5 })).proposal;
  await book.confirm(q.id);
  book.update({ orderId: 42, status: "Submitted" });
  assert.ok((await book.cancel(q.id)).ok);
  assert.deepEqual(broker.sent.at(-1), ["cancel", 42]);
  book.update({ orderId: 42, status: "Cancelled", filled: 0 });
  assert.equal(book.get(q.id).status, "cancelled");
});

test("without a broker nothing is sent", async () => {
  const { book } = makeBook({ broker: null });
  const p = (await book.propose({ kind: "assistant", name: "Claude" }, { symbol: "AAPL", side: "buy", quantity: 1, limitPrice: 229.5 })).proposal;
  const r = await book.confirm(p.id);
  assert.equal(r.ok, false);
  assert.equal(book.get(p.id).status, "proposed");
});

const spread = (over = {}) => ({
  kind: "option", symbol: "AAPL", strategy: "bull_call_spread", quantity: 2, limitPrice: 3.4, tif: "DAY",
  legs: [{ action: "buy", right: "C", strike: 230, expiry: "20270115" }, { action: "sell", right: "C", strike: 240, expiry: "20270115" }],
  ...over,
});
const optCtx = (over = {}) => ({
  limits, account: { id: "DU1", currency: "USD", rates: {} }, quotes: [{ bid: 6.0, ask: 6.2 }, { bid: 2.7, ask: 2.9 }],
  quotesAt: NOW - 1000, currency: "USD", multiplier: 100, held: 0, allowed: true, sentToday: 0, now: NOW, ...over,
});

test("option orders: only strategies with a known maximum loss, legs the right way round", () => {
  assert.equal(parseOptionOrder(spread()).order.side, "buy");
  assert.match(parseOptionOrder(spread({ strategy: "naked_call" })).error, /unsupported/);
  assert.match(parseOptionOrder(spread({ legs: [spread().legs[1], spread().legs[0]] })).error, /leg 1 must buy/);
  assert.match(parseOptionOrder(spread({ legs: [spread().legs[0], { ...spread().legs[1], strike: 220 }] })).error, /wrong way round/);
  assert.match(parseOptionOrder(spread({ legs: [spread().legs[0], { ...spread().legs[1], expiry: "20270220" }] })).error, /same day/);
  assert.match(parseOptionOrder(spread({ limitPrice: 10 })).error, /below its width/);
  assert.match(parseOptionOrder(spread({ quantity: 0.5 })).error, /1 to 100/);
  assert.match(parseOptionOrder({ ...spread(), strategy: "cash_secured_put", legs: [{ action: "sell", right: "C", strike: 200, expiry: "20270115" }] }).error, /sell a put/);
});

test("option risk and checks", () => {
  const order = parseOptionOrder(spread()).order;
  assert.deepEqual(optionRisk(order), { maxLoss: 680, premium: 680, cash: 0 });
  const csp = parseOptionOrder({ kind: "option", symbol: "AAPL", strategy: "cash_secured_put", quantity: 1, limitPrice: 2.5, legs: [{ action: "sell", right: "P", strike: 220, expiry: "20270115" }] }).order;
  assert.deepEqual(optionRisk(csp), { maxLoss: 21750, premium: 250, cash: 22000 });

  const r = checkOptionOrder(order, optCtx());
  assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok)));
  assert.equal(r.valueBase, 680);
  const failing = (o, c) => checkOptionOrder(o, c).checks.filter((x) => !x.ok).map((x) => x.id);
  assert.deepEqual(failing(order, optCtx({ quotes: [{ bid: 4, ask: 4.2 }, { bid: 2.7, ask: 2.9 }] })), ["price"], "limit far from the 1.30 midpoint");
  assert.deepEqual(failing(order, optCtx({ quotesAt: NOW - 3_600_000 })), ["price"], "stale quotes");
  assert.deepEqual(failing(csp, optCtx({ quotes: [{ bid: 2.4, ask: 2.6 }] })), ["value", "day"], "a 21,750 USD obligation is over the limits");
  const cc = parseOptionOrder({ kind: "option", symbol: "AAPL", strategy: "covered_call", quantity: 2, limitPrice: 1.5, legs: [{ action: "sell", right: "C", strike: 240, expiry: "20270115" }] }).order;
  assert.deepEqual(failing(cc, optCtx({ quotes: [{ bid: 1.4, ask: 1.6 }], held: 150 })), ["held"], "two calls need 200 shares");
  assert.ok(checkOptionOrder(cc, optCtx({ quotes: [{ bid: 1.4, ask: 1.6 }], held: 200 })).ok);
});

test("an option proposal goes to the broker with its legs", async () => {
  const broker = fakeBroker();
  const store = new Map();
  const storage = { getValue: (k, d) => store.get(k) ?? d, setValue: (k, v) => store.set(k, structuredClone(v)) };
  const book = new ProposalBook({ storage, broker: () => broker, now: () => NOW, context: async () => { const { sentToday, now: _n, ...rest } = optCtx(); return rest; } });
  const { proposal } = await book.propose({ kind: "assistant", name: "Options Scout" }, spread());
  assert.equal(proposal.kind, "option");
  assert.equal(proposal.maxLoss, 680);
  await book.confirm(proposal.id);
  assert.equal(broker.sent[0].kind, "option");
  assert.deepEqual(broker.sent[0].legs.map((l) => `${l.action} ${l.strike}${l.right}`), ["buy 230C", "sell 240C"]);
  assert.equal(broker.sent[0].multiplier, 100);
});
