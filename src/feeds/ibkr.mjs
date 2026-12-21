import { IBApi, EventName, IBApiTickType as TickType } from "@stoqey/ib";
import PriceFeed from "./feed.mjs";
import { toIbkrContract } from "../symbol.mjs";

/** Real-time where the account has a subscription, 15-minute delayed otherwise. */
const MARKET_DATA_DELAYED_FALLBACK = 3;

const LAST_TICKS = new Set([TickType.LAST, TickType.DELAYED_LAST]);
const CLOSE_TICKS = new Set([TickType.CLOSE, TickType.DELAYED_CLOSE]);
const DELAYED_TICKS = new Set([TickType.DELAYED_LAST, TickType.DELAYED_CLOSE]);

// TWS API message codes, see interactivebrokers.github.io/tws-api/message_codes.html
const CODES = {
  CONNECT_FAIL: 502,
  NOT_CONNECTED: 504,
  CLIENT_ID_IN_USE: 326,
  CONNECTIVITY_LOST: 1100,
  CONNECTIVITY_RESTORED: [1101, 1102],
  NO_SECURITY: 200,
  NOT_SUBSCRIBED: [354, 10168],
};

/**
 * Prices from Interactive Brokers through a running TWS or IB Gateway.
 * Read-only: the feed only requests market data and never sends orders.
 */
export default class IbkrFeed extends PriceFeed {
  /**
   * @param {{ host: string, port: number, clientId: number }} settings
   * @param {string[]} symbols
   * @param {{ IBApi?: typeof IBApi, flushInterval?: number }} options  IBApi is swapped in tests.
   */
  constructor({ host = "127.0.0.1", port = 7497, clientId = 17 } = {}, symbols = [], { IBApi: Api = IBApi, ...options } = {}) {
    super(symbols, options);
    this.host = host;
    this.port = port;
    this.clientId = clientId;
    this.Api = Api;
    this.ib = null;
    this.ready = false;
    this.nextReqId = 1;
    this.reqIds = new Map(); // symbol -> reqId
    this.symbolsByReq = new Map(); // reqId -> symbol
    this.hasLast = new Set(); // symbols that have had a real trade price
  }

  connect() {
    this.#teardown();
    // While retrying, keep showing why instead of flashing "connecting".
    if (this.status !== "no-gateway" && this.status !== "offline") this.setStatus("connecting");
    const ib = new this.Api({ host: this.host, port: this.port });
    this.ib = ib;

    ib.on(EventName.nextValidId, () => {
      if (this.ib !== ib || this.ready) return;
      this.ready = true;
      this.resetBackoff();
      this.setStatus("live");
      ib.reqMarketDataType(MARKET_DATA_DELAYED_FALLBACK);
      this.symbols.forEach((symbol) => this.#request(symbol));
      this.startFlushing();
    });

    ib.on(EventName.tickPrice, (reqId, field, value) => {
      if (this.ib !== ib) return;
      this.#handleTick(reqId, field, value);
    });

    ib.on(EventName.error, (error, code, reqId) => {
      if (this.ib !== ib) return;
      this.#handleError(error, code, reqId);
    });

    ib.on(EventName.disconnected, () => {
      if (this.ib !== ib) return;
      this.#lost(this.ready ? "offline" : "no-gateway");
    });

    ib.connect(this.clientId);
  }

  onSubscribe(symbol) {
    if (this.ready) this.#request(symbol);
  }

  onUnsubscribe(symbol) {
    const reqId = this.reqIds.get(symbol);
    if (reqId === undefined) return;
    this.reqIds.delete(symbol);
    this.symbolsByReq.delete(reqId);
    this.hasLast.delete(symbol);
    if (this.ready) this.ib.cancelMktData(reqId);
  }

  close() {
    super.close();
    this.#teardown();
  }

  #request(symbol) {
    const contract = toIbkrContract(symbol);
    if (!contract) {
      this.emit("symbol-error", { symbol, message: "IBKR feed doesn't know this market." });
      return;
    }
    const reqId = this.nextReqId++;
    this.reqIds.set(symbol, reqId);
    this.symbolsByReq.set(reqId, symbol);
    this.ib.reqMktData(reqId, contract, "", false, false);
  }

  #handleTick(reqId, field, value) {
    const symbol = this.symbolsByReq.get(reqId);
    if (!symbol || !Number.isFinite(value) || value <= 0) return;

    const isLast = LAST_TICKS.has(field);
    const isClose = CLOSE_TICKS.has(field);
    if (!isLast && !isClose) return;
    // Use the previous close only until a real trade comes in.
    if (isClose && this.hasLast.has(symbol)) return;
    if (isLast) this.hasLast.add(symbol);

    this.push({
      symbol,
      price: value,
      time: Date.now(),
      currency: toIbkrContract(symbol).currency,
      delayed: DELAYED_TICKS.has(field),
      isClose,
    });
  }

  #handleError(error, code, reqId) {
    const symbol = this.symbolsByReq.get(reqId);
    if (code === CODES.NO_SECURITY && symbol) {
      this.emit("symbol-error", { symbol, message: "IBKR has no stock with this symbol." });
    } else if (CODES.NOT_SUBSCRIBED.includes(code) && symbol) {
      this.emit("symbol-error", { symbol, message: "Your IBKR account has no market data for this symbol." });
    } else if (code === CODES.CLIENT_ID_IN_USE) {
      this.#teardown();
      this.setStatus("client-id-in-use");
    } else if (code === CODES.CONNECT_FAIL || code === CODES.NOT_CONNECTED) {
      this.#lost(this.ready ? "offline" : "no-gateway");
    } else if (code === CODES.CONNECTIVITY_LOST) {
      this.setStatus("offline");
    } else if (CODES.CONNECTIVITY_RESTORED.includes(code)) {
      this.setStatus("live");
    }
    // Other codes (21xx data-farm notices, 10167 "showing delayed data") are informational.
  }

  #lost(state) {
    this.#teardown();
    this.setStatus(state);
    this.scheduleReconnect();
  }

  #teardown() {
    clearTimeout(this.reconnectTimer);
    this.stopFlushing();
    const ib = this.ib;
    this.ib = null;
    this.ready = false;
    this.reqIds.clear();
    this.symbolsByReq.clear();
    this.hasLast.clear();
    if (ib) {
      try {
        ib.disconnect();
      } catch {
        // already gone
      }
    }
  }
}
