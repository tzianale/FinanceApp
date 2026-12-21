import EventEmitter from "events";

const MAX_RECONNECT_DELAY_MS = 60000;

/**
 * Shared behaviour of every price feed.
 *
 * Prices are buffered per symbol and flushed on an interval, so a busy ticker
 * never starves a quiet one and the window is not redrawn on every tick.
 *
 * Events:
 *  - "status" (state)  see STATUS in renderer/renderer.js
 *  - "trades" ({ symbol, price, time, currency?, delayed? }[])
 *  - "symbol-error" ({ symbol, message })
 *  - "reference" ({ symbol, prevClose })  previous session's closing price
 *  - "portfolio" (positions[])  only feeds with supportsPortfolio
 *  - "activity" ({ trades, orders })  only feeds with supportsActivity
 *  - "details" ({ [symbol]: { bid, ask, dayHigh, dayLow, dayOpen, high52, low52, dividends } })
 *  - "account" ([{ id, currency, netLiquidation, cash, buyingPower, dailyPnL, ... }])
 */
export default class PriceFeed extends EventEmitter {
  constructor(symbols = [], { flushInterval = 2000 } = {}) {
    super();
    this.symbols = new Set(symbols);
    this.flushInterval = flushInterval;
    this.pending = new Map();
    this.flushTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelay = 1000;
    this.status = null;
  }

  subscribe(symbol) {
    if (this.symbols.has(symbol)) return;
    this.symbols.add(symbol);
    this.onSubscribe(symbol);
  }

  unsubscribe(symbol) {
    if (!this.symbols.delete(symbol)) return;
    this.pending.delete(symbol);
    this.onUnsubscribe(symbol);
  }

  close() {
    clearTimeout(this.reconnectTimer);
    this.stopFlushing();
    this.pending.clear();
  }

  /** Whether this feed can list account positions. */
  get supportsPortfolio() {
    return false;
  }

  /** Whether this feed can load price history for charts. */
  get supportsHistory() {
    return false;
  }

  /** Whether this feed can report account balances and daily P&L. */
  /** Market scanner for the Discover page, see scan(). */
  get supportsScanner() {
    return false;
  }

  /** @returns {Promise<{rank, symbol, name, currency, price, change, delayed}[]>} */
  scan() {
    return Promise.reject(new Error("This price source has no market scanner."));
  }

  /** Option chains, see getOptionChain() in the IBKR and demo feeds. */
  get supportsOptions() {
    return false;
  }

  getOptionChain() {
    return Promise.reject(new Error("This price source has no option chains."));
  }

  /**
   * Whether submitOrder() works. Feeds that take orders emit
   * "order-status" ({ orderId, status, filled, avgPrice }) and
   * "order-error" ({ orderId, message }) for orders they sent.
   * Only ProposalBook.confirm() calls submitOrder, after the user clicks Send.
   */
  get supportsOrders() {
    return false;
  }

  /** @returns {Promise<number>} the broker's order id */
  submitOrder() {
    return Promise.reject(new Error("This price source can't take orders."));
  }

  cancelOrder() {
    return Promise.reject(new Error("This price source can't take orders."));
  }

  /** Recent trades and open orders ("activity" events). */
  get supportsActivity() {
    return false;
  }

  get supportsAccount() {
    return false;
  }

  /** Finds stocks by ticker or name. */
  searchSymbols() {
    return Promise.reject(new Error("This price feed can't search."));
  }

  /** Loads price bars for a chart; see src/history.mjs. */
  getHistory() {
    return Promise.reject(new Error("This price feed has no price history."));
  }

  reference(symbol, prevClose) {
    if (this.symbols.has(symbol) && Number.isFinite(prevClose) && prevClose > 0) {
      this.emit("reference", { symbol, prevClose });
    }
  }

  // Overridden by feeds.
  connect() {}
  onSubscribe() {}
  onUnsubscribe() {}

  /** Records a price; the newest one per symbol wins. */
  push(trade) {
    if (!this.symbols.has(trade.symbol)) return;
    const previous = this.pending.get(trade.symbol);
    if (!previous || trade.time >= previous.time) this.pending.set(trade.symbol, trade);
  }

  startFlushing() {
    this.stopFlushing();
    this.flushTimer = setInterval(() => this.flush(), this.flushInterval);
  }

  stopFlushing() {
    clearInterval(this.flushTimer);
    this.flushTimer = null;
  }

  flush() {
    if (this.pending.size === 0) return;
    const trades = [...this.pending.values()];
    this.pending.clear();
    this.emit("trades", trades);
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
  }

  resetBackoff() {
    this.reconnectDelay = 1000;
  }

  setStatus(state) {
    if (this.status === state) return;
    this.status = state;
    this.emit("status", state);
  }
}
