/**
 * The DayTrader: on a timer, asks a brain about each stock in the mandate,
 * runs the answer through the risk gate, and sends what passes as paper
 * limit orders through the same proposal book and guard as every other
 * order, then confirms them itself (the mandate is the user's approval).
 * It tracks the positions it opened from its own fills, stops at the daily
 * loss limit, and closes everything before the market closes.
 */
import EventEmitter from "events";
import { BarBuilder, indicators } from "./indicators.mjs";
import { normalizeMandate, parseDecision, vetDecision, DEFAULT_MANDATE } from "./mandate.mjs";
import { marketOfSymbol, openTime, closeTime, localDay } from "../summary.mjs";

const FINAL = new Set(["filled", "cancelled", "failed", "declined", "expired"]);
const LOG_KEEP = 300;
const round2 = (v) => Math.round(v * 100) / 100;
const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);

export default class DayTrader extends EventEmitter {
  /**
   * @param {object} options
   * @param {object} options.manager StockManager (or a stand-in in tests)
   * @param {object} options.storage getValue/setValue
   * @param {(mandate) => object} options.brainFor builds the brain, or throws with a message for the user
   * @param {boolean} options.marketHours false in the demo: the market is always open
   */
  constructor({ manager, storage, brainFor, now = Date.now, marketHours = true, setTimer = setInterval, clearTimer = clearInterval }) {
    super();
    Object.assign(this, { manager, storage, brainFor, now, marketHours, setTimer, clearTimer });
    this.running = false;
    this.mandate = null;
    this.brain = null;
    this.books = new Map(); // symbol -> { bars, shares, avgCost, realized, currency, pendingId, pendingSince }
    this.orders = new Map(); // proposal id -> { symbol, side, seen }
    this.log = storage.getValue("daytraderLog", []);
    this.trades = storage.getValue("daytraderTrades", { day: null, count: 0 });
    this.review = storage.getValue("daytraderReview", null);
    this.timer = null;
    this.busy = false;
    this.failures = 0;
    this.nextAt = null;
    this.stopReason = null;

    manager.on("updated", (stocks) => this.#onPrices(stocks));
    manager.on("trading", (state) => {
      if (state?.change?.proposal) this.#onProposal(state.change.proposal);
    });
  }

  // ---- State for the window ---------------------------------------------

  get savedMandate() {
    return { ...DEFAULT_MANDATE, ...this.storage.getValue("daytraderMandate", {}) };
  }

  state() {
    const base = this.manager.baseCurrency?.() ?? null;
    return {
      running: this.running,
      mandate: this.mandate ?? this.savedMandate,
      brain: this.brain ? { id: this.brain.id, name: this.brain.name } : null,
      startedAt: this.startedAt ?? null,
      nextAt: this.running ? this.nextAt : null,
      stopReason: this.stopReason,
      tradesToday: this.#tradesToday(),
      baseCurrency: base,
      pnlBase: round2(this.#pnlBase()),
      stocks: [...this.books.entries()].map(([symbol, b]) => {
        const price = this.#price(symbol);
        return {
          symbol, currency: b.currency, price, shares: b.shares, avgCost: b.shares ? round2(b.avgCost) : null,
          realized: round2(b.realized), unrealized: b.shares && price ? round2(b.shares * (price - b.avgCost)) : 0,
          pending: Boolean(b.pendingId), last: this.log.find((e) => e.symbol === symbol) ?? null,
        };
      }),
      log: this.log.slice(0, 100),
      review: this.review,
    };
  }

  #changed() {
    this.emit("change", this.state());
  }

  // ---- Start and stop ----------------------------------------------------

  async start(input) {
    if (this.running) return { ok: false, error: "The DayTrader is already running." };
    const allowed = this.manager.getStocks().map((s) => s.symbol);
    const { mandate, error } = normalizeMandate(input, { allowedSymbols: allowed });
    if (error) return { ok: false, error };
    const trading = this.manager.getTrading();
    if (!trading.supported) return { ok: false, error: "Connect to Interactive Brokers (or use the demo) first." };
    if (!trading.limits.enabled) return { ok: false, error: "Turn on order proposals in Settings first." };
    if (!trading.account?.paper) return { ok: false, error: "The DayTrader only trades paper accounts." };
    try {
      this.brain = this.brainFor(mandate);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    this.storage.setValue("daytraderMandate", mandate);
    this.mandate = mandate;
    this.stopReason = null;
    this.failures = 0;
    this.startedAt = this.now();
    this.dayStartLog = this.log.length;

    // Keep books for stocks that still hold shares from an earlier run.
    for (const symbol of mandate.symbols) {
      const stock = this.manager.getStocks().find((s) => s.symbol === symbol);
      const book = this.books.get(symbol) ?? { shares: 0, avgCost: 0, realized: 0, pendingId: null, pendingSince: null };
      book.currency = stock?.currency ?? book.currency ?? null;
      book.bars = new BarBuilder(5);
      const history = await this.manager.getHistory(symbol, "1D");
      if (history?.ok) book.bars.seed(history.bars.map((b) => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v ?? 0 })));
      this.books.set(symbol, book);
    }
    this.running = true;
    this.#note(null, `Started with ${this.brain.name}: ${mandate.symbols.join(", ")}, every ${mandate.intervalMin} min.`);
    this.timer = this.setTimer(() => this.runCycle(), mandate.intervalMin * 60_000);
    this.nextAt = this.now() + mandate.intervalMin * 60_000;
    this.runCycle();
    return { ok: true };
  }

  /** Stops deciding; with flatten, also cancels its orders and sells what it holds. */
  async stop(reason = "Stopped by you.", { flatten = true } = {}) {
    if (!this.running && !flatten) return { ok: true };
    this.running = false;
    this.clearTimer(this.timer);
    this.timer = null;
    this.stopReason = reason;
    this.#note(null, reason);
    if (flatten) await this.#flattenAll("Closing the position as the DayTrader stops.");
    this.review = this.#makeReview();
    this.storage.setValue("daytraderReview", this.review);
    this.emit("stopped", { reason, review: this.review });
    this.#changed();
    return { ok: true };
  }

  // ---- The decision loop -------------------------------------------------

  /** One round of decisions; public so tests and the "Decide now" button can run it. */
  async runCycle() {
    if (!this.running || this.busy) return;
    this.busy = true;
    this.nextAt = this.now() + this.mandate.intervalMin * 60_000;
    try {
      for (const symbol of this.mandate.symbols) {
        if (!this.running) break;
        await this.#decide(symbol);
      }
    } finally {
      this.busy = false;
      this.#changed();
    }
  }

  #session(symbol) {
    if (!this.marketHours) return { open: true, closing: false, minutesToClose: null, dayStart: 0 };
    const market = marketOfSymbol(symbol);
    const now = this.now();
    const open = openTime(market, now);
    const close = closeTime(market, now, this.manager.marketHours?.(market));
    if (open === null || close === null || now < open + 5 * 60_000 || now >= close) return { open: false };
    const minutesToClose = Math.round((close - now) / 60_000);
    return { open: true, closing: minutesToClose <= this.mandate.flattenMinutes, minutesToClose, dayStart: open };
  }

  async #decide(symbol) {
    const book = this.books.get(symbol);
    const price = this.#price(symbol);
    const session = this.#session(symbol);
    if (!session.open) {
      if (this.log[0]?.symbol !== symbol || this.log[0]?.outcome !== "Market closed") this.#entry(symbol, { kind: "info", outcome: "Market closed" });
      return;
    }
    // An order that hasn't filled by the next round is stale.
    if (book.pendingId && this.now() - book.pendingSince >= this.mandate.intervalMin * 60_000 - 5_000) {
      await this.manager.cancelProposal(book.pendingId);
      this.#entry(symbol, { kind: "info", outcome: "Cancelled an order that didn't fill" });
    }
    if (session.closing) {
      if (book.shares > 0 && !book.pendingId) await this.#send(symbol, { side: "sell", quantity: book.shares, limitPrice: round2(price * 0.998) }, "Market closes soon; closing the position.", "flatten");
      return;
    }

    const snapshot = this.#snapshot(symbol, price, session);
    let raw;
    try {
      raw = await this.brain.decide(snapshot);
      this.failures = 0;
    } catch (e) {
      this.failures += 1;
      this.#entry(symbol, { kind: "error", outcome: `Decision failed: ${e.message}` });
      if (this.failures >= 3) await this.stop(`Paused: the decision maker failed three times in a row (${e.message}). Positions are kept.`, { flatten: false });
      return;
    }
    const { decision, error } = parseDecision(raw);
    if (error) {
      this.#entry(symbol, { kind: "error", outcome: error });
      return;
    }
    const verdict = vetDecision(decision, {
      price, position: book.shares, tradesToday: this.#tradesToday(), pending: Boolean(book.pendingId),
      closing: session.closing, mandate: this.mandate,
    });
    if (!verdict.ok) {
      this.#entry(symbol, { kind: verdict.held ? "hold" : "blocked", ...decision, outcome: verdict.held ? "Hold" : `Blocked: ${verdict.reason}` });
      return;
    }
    await this.#send(symbol, verdict.order, decision.reason, verdict.cut ? "cut" : null);
  }

  #snapshot(symbol, price, session) {
    const book = this.books.get(symbol);
    const bars = book.bars.bars;
    return {
      version: 1,
      time: new Date(this.now()).toISOString(),
      symbol,
      currency: book.currency,
      price: round4(price),
      position: {
        shares: book.shares,
        avgCost: book.shares ? round2(book.avgCost) : null,
        unrealized: book.shares ? round2(book.shares * (price - book.avgCost)) : 0,
        realized: round2(book.realized),
      },
      dayPnl: { value: round2(this.#pnlBase()), currency: this.manager.baseCurrency?.() ?? null, lossStop: this.mandate.dailyLossStop },
      limits: {
        maxPositionValue: this.mandate.maxPositionValue,
        tradesLeft: Math.max(0, this.mandate.maxTradesPerDay - this.#tradesToday()),
        minutesToClose: session.minutesToClose,
        intervalMin: this.mandate.intervalMin,
      },
      indicators: indicators(bars, session.dayStart),
      bars: bars.slice(-24).map((b) => [hhmm(b.time), round4(b.open), round4(b.high), round4(b.low), round4(b.close), b.volume]),
      barFormat: ["time UTC", "open", "high", "low", "close", "volume"],
      recentDecisions: this.log.filter((e) => e.symbol === symbol && e.kind !== "info").slice(0, 5).map((e) => ({ time: hhmm(e.at), action: e.action, quantity: e.quantity, limitPrice: e.limitPrice, outcome: e.outcome })),
    };
  }

  async #send(symbol, order, reason, note = null) {
    const book = this.books.get(symbol);
    const source = { kind: "bot", name: `DayTrader · ${this.brain?.name ?? "stop"}` };
    const proposed = await this.manager.proposeOrder(source, { symbol, side: order.side, quantity: order.quantity, limitPrice: order.limitPrice, tif: "DAY", reason });
    if (!proposed.ok) {
      this.#entry(symbol, { kind: "blocked", action: order.side, ...order, reason, outcome: `Blocked by the order checks: ${(proposed.problems ?? [proposed.error]).join("; ")}` });
      return false;
    }
    const id = proposed.proposal.id;
    this.orders.set(id, { symbol, side: order.side, seen: 0 });
    const sent = await this.manager.confirmProposal(id);
    if (!sent.ok) {
      this.orders.delete(id);
      this.#entry(symbol, { kind: "error", action: order.side, ...order, reason, outcome: `Not sent: ${[sent.error, ...(sent.problems ?? [])].join(" ")}` });
      return false;
    }
    book.pendingId = id;
    book.pendingSince = this.now();
    this.#countTrade();
    this.#entry(symbol, { kind: "sent", action: order.side, ...order, reason, outcome: `Sent: ${order.side} ${order.quantity} at ${order.limitPrice}${note === "cut" ? " (cut to the position limit)" : ""}`, id });
    return true;
  }

  async #flattenAll(reason) {
    for (const [symbol, book] of this.books) {
      if (book.pendingId) await this.manager.cancelProposal(book.pendingId);
      book.pendingId = null;
      const price = this.#price(symbol);
      if (book.shares > 0 && price) await this.#send(symbol, { side: "sell", quantity: book.shares, limitPrice: round2(price * 0.995) }, reason, "flatten");
    }
  }

  // ---- Prices, fills and P&L --------------------------------------------

  #price(symbol) {
    return this.manager.getStocks().find((s) => s.symbol === symbol)?.price ?? null;
  }

  #onPrices(stocks) {
    const now = this.now();
    for (const s of stocks) this.books.get(s.symbol)?.bars?.tick(now, s.price);
    if (this.running && this.#pnlBase() <= -this.mandate.dailyLossStop && !this.stopping) {
      this.stopping = true;
      this.stop(`Daily loss stop reached (${round2(this.#pnlBase())} ${this.manager.baseCurrency?.() ?? ""}). Closing all positions.`).finally(() => {
        this.stopping = false;
      });
    }
  }

  #onProposal(p) {
    const mine = this.orders.get(p.id);
    if (!mine) return;
    const book = this.books.get(mine.symbol);
    const delta = (p.filled ?? 0) - mine.seen;
    if (delta > 0 && p.avgPrice > 0) {
      mine.seen = p.filled;
      if (mine.side === "buy") {
        book.avgCost = (book.shares * book.avgCost + delta * p.avgPrice) / (book.shares + delta);
        book.shares += delta;
      } else {
        const qty = Math.min(delta, book.shares);
        book.realized += qty * (p.avgPrice - book.avgCost);
        book.shares -= qty;
        if (book.shares === 0) book.avgCost = 0;
      }
      const at = Math.round(p.avgPrice * 10000) / 10000;
      this.#entry(mine.symbol, { kind: "fill", action: mine.side, quantity: delta, limitPrice: at, outcome: `Filled: ${mine.side} ${delta} at ${at}` });
    }
    if (FINAL.has(p.status)) {
      this.orders.delete(p.id);
      if (book.pendingId === p.id) book.pendingId = null;
    }
    this.#changed();
  }

  #pnlBase() {
    let total = 0;
    for (const [symbol, b] of this.books) {
      const price = this.#price(symbol);
      const pnl = b.realized + (b.shares && price ? b.shares * (price - b.avgCost) : 0);
      total += this.manager.toBase?.(pnl, b.currency) ?? pnl;
    }
    return total;
  }

  #tradesToday() {
    return this.trades.day === localDay(this.now()) ? this.trades.count : 0;
  }

  #countTrade() {
    const day = localDay(this.now());
    this.trades = { day, count: (this.trades.day === day ? this.trades.count : 0) + 1 };
    this.storage.setValue("daytraderTrades", this.trades);
  }

  #makeReview() {
    const since = this.startedAt ?? 0;
    const entries = this.log.filter((e) => e.at >= since);
    return {
      at: this.now(),
      reason: this.stopReason,
      brain: this.brain?.name ?? null,
      orders: entries.filter((e) => e.kind === "sent").length,
      fills: entries.filter((e) => e.kind === "fill").length,
      decisions: entries.filter((e) => ["sent", "hold", "blocked"].includes(e.kind)).length,
      blocked: entries.filter((e) => e.kind === "blocked").length,
      pnlBase: round2(this.#pnlBase()),
      baseCurrency: this.manager.baseCurrency?.() ?? null,
      stocks: [...this.books.entries()].map(([symbol, b]) => ({ symbol, realized: round2(b.realized), shares: b.shares })),
    };
  }

  // ---- Log ---------------------------------------------------------------

  #entry(symbol, fields) {
    const entry = { at: this.now(), symbol, brain: this.brain?.name ?? null, action: null, quantity: null, limitPrice: null, reason: "", ...fields };
    delete entry.side;
    this.log.unshift(entry);
    if (this.log.length > LOG_KEEP) this.log.length = LOG_KEEP;
    this.storage.setValue("daytraderLog", this.log);
    this.emit("entry", entry);
    this.#changed();
  }

  #note(symbol, text) {
    this.#entry(symbol, { kind: "info", outcome: text });
  }
}
