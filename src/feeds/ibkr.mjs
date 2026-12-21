import { IBApi, EventName, IBApiTickType as TickType } from "@stoqey/ib";
import PriceFeed from "./feed.mjs";
import { toIbkrContract, fromIbkrContract, marketName } from "../symbol.mjs";
import { RANGES, parseIbkrTime, cleanBars } from "../history.mjs";

// Position price requests use their own id range so they never clash with the watchlist's.
const POSITION_REQ_BASE = 1_000_000;
const HISTORY_REQ_BASE = 2_000_000;
const SEARCH_REQ_BASE = 3_000_000;
const ACCOUNT_REQ_BASE = 4_000_000;
const HISTORY_TIMEOUT_MS = 30_000;
const SEARCH_TIMEOUT_MS = 10_000;
// IBKR allows one symbol search per second.
const SEARCH_MIN_GAP_MS = 1_000;

// Extra data with each quote: 165 = 52-week high/low, 456 = IB dividends.
const GENERIC_TICKS = "165,456";
const ACCOUNT_TAGS = "NetLiquidation,TotalCashValue,BuyingPower,AvailableFunds,GrossPositionValue,ExcessLiquidity";
const ACCOUNT_FIELDS = {
  NetLiquidation: "netLiquidation",
  TotalCashValue: "cash",
  BuyingPower: "buyingPower",
  AvailableFunds: "availableFunds",
  GrossPositionValue: "grossPositionValue",
  ExcessLiquidity: "excessLiquidity",
};

/** Quote fields shown in the chart window, real-time and delayed tick types alike. */
const DETAIL_TICKS = new Map([
  [TickType.BID, "bid"], [TickType.DELAYED_BID, "bid"],
  [TickType.ASK, "ask"], [TickType.DELAYED_ASK, "ask"],
  [TickType.HIGH, "dayHigh"], [TickType.DELAYED_HIGH, "dayHigh"],
  [TickType.LOW, "dayLow"], [TickType.DELAYED_LOW, "dayLow"],
  [TickType.OPEN, "dayOpen"], [TickType.DELAYED_OPEN, "dayOpen"],
  [TickType.LOW_52_WEEK, "low52"],
  [TickType.HIGH_52_WEEK, "high52"],
]);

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
    this.positions = new Map(); // "account|conId" -> raw position
    this.positionsByReq = new Map(); // reqId -> "account|conId"
    this.nextPositionReqId = POSITION_REQ_BASE;
    this.histories = new Map(); // reqId -> pending history request
    this.nextHistoryReqId = HISTORY_REQ_BASE;
    this.searches = new Map(); // reqId -> pending symbol search
    this.nextSearchReqId = SEARCH_REQ_BASE;
    this.lastSearchAt = 0;
    this.details = new Map(); // symbol -> quote details
    this.detailsDirty = false;
    this.accounts = new Map(); // account id -> summary and P&L
    this.pnlReqs = new Map(); // reqId -> account id
    this.accountDirty = false;
    this.portfolioDirty = false;
  }

  get supportsPortfolio() {
    return true;
  }

  get supportsHistory() {
    return true;
  }

  get supportsAccount() {
    return true;
  }

  /**
   * Searches IBKR for stocks by ticker or company name.
   * @returns {Promise<{ symbol: string, ticker: string, name: string, market: string, currency: string }[]>}
   */
  async searchSymbols(query) {
    if (!this.ready) throw new Error("Connect to TWS or IB Gateway to search.");
    const wait = SEARCH_MIN_GAP_MS - (Date.now() - this.lastSearchAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (!this.ready) throw new Error("Lost the connection to TWS.");
    this.lastSearchAt = Date.now();
    const reqId = this.nextSearchReqId++;
    const descriptions = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.searches.delete(reqId);
        reject(new Error("TWS didn't answer the search. Try again."));
      }, SEARCH_TIMEOUT_MS);
      this.searches.set(reqId, { resolve, reject, timer });
      this.ib.reqMatchingSymbols(reqId, query);
    });
    const results = [];
    const seen = new Set();
    for (const { contract } of descriptions) {
      if (contract?.secType !== "STK") continue;
      const symbol = fromIbkrContract(contract);
      if (!symbol || seen.has(symbol)) continue;
      seen.add(symbol);
      results.push({
        symbol,
        ticker: symbol.replace(/^.*:/, ""),
        name: contract.description || "",
        market: marketName(symbol, contract.primaryExch),
        currency: contract.currency,
      });
    }
    return results;
  }

  /**
   * Loads price bars for a chart.
   * @param {string} symbol
   * @param {keyof RANGES} range
   * @returns {Promise<{ t: number, o: number, h: number, l: number, c: number }[]>}
   */
  getHistory(symbol, range) {
    if (!this.ready) return Promise.reject(new Error("Not connected to TWS or IB Gateway."));
    const contract = toIbkrContract(symbol);
    if (!contract) return Promise.reject(new Error("IBKR feed doesn't know this market."));
    const [duration, barSize] = RANGES[range].ibkr;
    const reqId = this.nextHistoryReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.histories.delete(reqId);
        this.ib?.cancelHistoricalData(reqId);
        reject(new Error("TWS didn't send the price history in time. Try again."));
      }, HISTORY_TIMEOUT_MS);
      this.histories.set(reqId, { bars: [], resolve, reject, timer });
      // Regular trading hours only (useRTH 1); formatDate 2 gives epoch seconds for intraday bars.
      this.ib.reqHistoricalData(reqId, contract, "", duration, barSize, "TRADES", 1, 2, false);
    });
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
      ib.reqPositions();
      ib.reqAccountSummary(ACCOUNT_REQ_BASE, "All", ACCOUNT_TAGS);
      this.startFlushing();
    });

    // TWS lists the accounts this login can see; ask for each one's daily P&L.
    ib.on(EventName.managedAccounts, (list) => {
      if (this.ib !== ib) return;
      for (const id of String(list).split(",").map((a) => a.trim()).filter(Boolean)) {
        if ([...this.pnlReqs.values()].includes(id)) continue;
        const reqId = ACCOUNT_REQ_BASE + 1 + this.pnlReqs.size;
        this.pnlReqs.set(reqId, id);
        this.#account(id);
        ib.reqPnL(reqId, id, "");
      }
    });

    ib.on(EventName.accountSummary, (reqId, account, tag, value, currency) => {
      if (this.ib !== ib || !ACCOUNT_FIELDS[tag]) return;
      const entry = this.#account(account);
      entry[ACCOUNT_FIELDS[tag]] = Number(value);
      if (currency) entry.currency = currency;
      this.accountDirty = true;
    });

    ib.on(EventName.pnl, (reqId, dailyPnL, unrealizedPnL, realizedPnL) => {
      if (this.ib !== ib) return;
      const id = this.pnlReqs.get(reqId);
      if (!id) return;
      const entry = this.#account(id);
      // TWS sends a huge sentinel value when a number isn't available.
      const clean = (v) => (Number.isFinite(v) && Math.abs(v) < 1e300 ? v : null);
      entry.dailyPnL = clean(dailyPnL);
      entry.unrealizedPnL = clean(unrealizedPnL);
      entry.realizedPnL = clean(realizedPnL);
      this.accountDirty = true;
    });

    ib.on(EventName.symbolSamples, (reqId, descriptions) => {
      const search = this.searches.get(reqId);
      if (!search) return;
      this.searches.delete(reqId);
      clearTimeout(search.timer);
      search.resolve(descriptions ?? []);
    });

    ib.on(EventName.tickString, (reqId, field, value) => {
      if (this.ib !== ib || field !== TickType.IB_DIVIDENDS) return;
      const symbol = this.symbolsByReq.get(reqId);
      if (symbol) this.#setDetail(symbol, "dividends", parseDividends(value));
    });

    ib.on(EventName.position, (account, contract, quantity, avgCost) => {
      if (this.ib !== ib) return;
      this.#handlePosition(account, contract, Number(quantity), Number(avgCost));
    });

    ib.on(EventName.historicalData, (reqId, time, open, high, low, close) => {
      if (this.ib !== ib) return;
      const request = this.histories.get(reqId);
      if (!request) return;
      if (String(time).startsWith("finished")) {
        this.#finishHistory(reqId, null);
        return;
      }
      request.bars.push({ t: parseIbkrTime(time), o: open, h: high, l: low, c: close });
    });

    ib.on(EventName.positionEnd, () => {
      if (this.ib !== ib) return;
      this.portfolioDirty = true;
      this.flush();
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
    this.details.delete(symbol);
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
    this.ib.reqMktData(reqId, contract, GENERIC_TICKS, false, false);
  }

  #account(id) {
    if (!this.accounts.has(id)) this.accounts.set(id, { id });
    return this.accounts.get(id);
  }

  #setDetail(symbol, key, value) {
    const entry = this.details.get(symbol) ?? {};
    entry[key] = value;
    this.details.set(symbol, entry);
    this.detailsDirty = true;
  }

  flush() {
    super.flush();
    if (this.detailsDirty) {
      this.detailsDirty = false;
      this.emit("details", Object.fromEntries([...this.details].map(([k, v]) => [k, { ...v }])));
    }
    if (this.accountDirty) {
      this.accountDirty = false;
      this.emit("account", [...this.accounts.values()].map((a) => ({ ...a })));
    }
    if (this.portfolioDirty) {
      this.portfolioDirty = false;
      this.emit("portfolio", [...this.positions.values()].map((p) => ({ ...p })));
    }
  }

  #handlePosition(account, contract, quantity, avgCost) {
    const key = `${account}|${contract.conId}`;
    const existing = this.positions.get(key);
    if (!Number.isFinite(quantity) || quantity === 0) {
      if (existing) {
        this.positions.delete(key);
        this.positionsByReq.delete(existing.reqId);
        this.ib.cancelMktData(existing.reqId);
        this.portfolioDirty = true;
      }
      return;
    }
    if (existing) {
      existing.quantity = quantity;
      existing.avgCost = avgCost;
    } else {
      const reqId = this.nextPositionReqId++;
      this.positions.set(key, {
        key,
        reqId,
        account,
        symbol: contract.localSymbol || contract.symbol,
        secType: contract.secType,
        currency: contract.currency,
        quantity,
        avgCost,
        multiplier: Number(contract.multiplier) || 1,
        price: null,
        delayed: false,
      });
      this.positionsByReq.set(reqId, key);
      this.ib.reqMktData(reqId, { conId: contract.conId, exchange: contract.exchange || "SMART" }, "", false, false);
    }
    this.portfolioDirty = true;
  }

  #handlePositionTick(position, field, value) {
    const isLast = LAST_TICKS.has(field);
    if (!isLast && !CLOSE_TICKS.has(field)) return;
    if (!isLast && position.hasLast) return;
    if (isLast) position.hasLast = true;
    position.price = value;
    position.delayed = DELAYED_TICKS.has(field);
    this.portfolioDirty = true;
  }

  #handleTick(reqId, field, value) {
    if (!Number.isFinite(value) || value <= 0) return;
    const positionKey = this.positionsByReq.get(reqId);
    if (positionKey) {
      this.#handlePositionTick(this.positions.get(positionKey), field, value);
      return;
    }
    const symbol = this.symbolsByReq.get(reqId);
    if (!symbol) return;

    if (DETAIL_TICKS.has(field)) {
      this.#setDetail(symbol, DETAIL_TICKS.get(field), value);
      return;
    }

    const isLast = LAST_TICKS.has(field);
    const isClose = CLOSE_TICKS.has(field);
    if (!isLast && !isClose) return;
    if (isClose) this.reference(symbol, value);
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

  #finishHistory(reqId, error) {
    const request = this.histories.get(reqId);
    if (!request) return;
    this.histories.delete(reqId);
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(cleanBars(request.bars));
  }

  /** Turns TWS's history errors into something a person can act on. */
  #historyError(code, error) {
    const text = String(error?.message ?? "");
    if (code === CODES.NO_SECURITY) return new Error("IBKR has no stock with this symbol.");
    if (/pacing/i.test(text)) return new Error("IBKR limits how fast history loads. Try again in a minute.");
    if (/permission|subscription/i.test(text)) {
      return new Error("Your IBKR account has no market data permissions for this history.");
    }
    return new Error(`TWS couldn't load the history${text ? `: ${text}` : "."}`);
  }

  #handleError(error, code, reqId) {
    const search = this.searches.get(reqId);
    if (search) {
      this.searches.delete(reqId);
      clearTimeout(search.timer);
      search.reject(new Error(`TWS couldn't search: ${error?.message ?? code}`));
      return;
    }
    if (this.histories.has(reqId)) {
      // "HMDS query returned no data" means an empty range, not a failure.
      if (/no data/i.test(String(error?.message ?? ""))) this.#finishHistory(reqId, null);
      else this.#finishHistory(reqId, this.#historyError(code, error));
      return;
    }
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
    // Positions are sent again after reconnecting; keep showing the last known ones until then.
    this.positions.clear();
    this.positionsByReq.clear();
    for (const reqId of [...this.histories.keys()]) {
      this.#finishHistory(reqId, new Error("Lost the connection to TWS."));
    }
    for (const [reqId, search] of this.searches) {
      clearTimeout(search.timer);
      search.reject(new Error("Lost the connection to TWS."));
      this.searches.delete(reqId);
    }
    this.pnlReqs.clear();
    this.details.clear();
    if (ib) {
      try {
        ib.disconnect();
      } catch {
        // already gone
      }
    }
  }
}

/**
 * IB dividends tick: "past12,next12,nextDate,nextAmount", e.g. "0.83,0.92,20270115,0.23".
 * Missing parts are empty.
 */
export function parseDividends(value) {
  const [past12, next12, date, amount] = String(value ?? "").split(",");
  const num = (v) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(date ?? "");
  return {
    past12: num(past12),
    next12: num(next12),
    nextDate: d ? Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), 12) : null,
    nextAmount: num(amount),
  };
}
