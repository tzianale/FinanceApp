import { IBApi, EventName, IBApiTickType as TickType, ScanCode } from "@stoqey/ib";
import PriceFeed from "./feed.mjs";
import { toIbkrContract, fromIbkrContract, marketName, niceCompanyName } from "../symbol.mjs";
import { RANGES, parseIbkrTime, cleanBars } from "../history.mjs";
import { executionView, buildTrades, orderView, isFinishedOrder } from "../activity.mjs";
import { parseTradingHours } from "../sessions.mjs";
import { SCANS, locationsFromXml, pickLocationCodes, scanSymbol, changePct } from "../scanner.mjs";
import { futureExpirations, strikesNear } from "../options.mjs";

// Position price requests use their own id range so they never clash with the watchlist's.
const POSITION_REQ_BASE = 1_000_000;
const HISTORY_REQ_BASE = 2_000_000;
const SEARCH_REQ_BASE = 3_000_000;
const ACCOUNT_REQ_BASE = 4_000_000;
const PNL_SINGLE_REQ_BASE = 5_000_000;
const EXEC_REQ_BASE = 6_000_000;
const CONTRACT_REQ_BASE = 7_000_000;
const NAME_REQ_BASE = 7_500_000;
const SCAN_REQ_BASE = 8_000_000;
const SNAPSHOT_REQ_BASE = 9_000_000;
const OPTION_REQ_BASE = 10_000_000;
const OPTION_QUOTE_MS = 6_000; // how long option quotes stream before the chain is returned
const OPTION_PARAMS_TTL_MS = 60 * 60_000;
const SCAN_ROWS = 15;
const SCAN_TIMEOUT_MS = 15_000;
const SCAN_PARAMS_TIMEOUT_MS = 20_000;
const SNAPSHOT_TIMEOUT_MS = 8_000;
// Trading hours cover about a week; refresh them while the app runs for days in the tray.
const CONTRACT_REFRESH_MS = 6 * 3_600_000;
// Trades placed in TWS aren't pushed to other API clients, so ask again now and then.
const ACTIVITY_REFRESH_MS = 60_000;
const HISTORY_TIMEOUT_MS = 30_000;
// Without a market data subscription (common on new paper accounts) TWS sends
// no quotes at all, not even delayed ones, but it does send historical bars.
// Stocks without a quote for this long get their price from the latest bar.
const QUOTE_SILENCE_MS = 20_000;
const BAR_POLL_MS = 60_000;
const SEARCH_TIMEOUT_MS = 10_000;
// IBKR allows one symbol search per second.
const SEARCH_MIN_GAP_MS = 1_000;

// Extra data with each quote: 165 = 52-week high/low, 456 = IB dividends.
const GENERIC_TICKS = "165,456";
// $LEDGER:ALL adds cash and the exchange rate to the base currency, per currency.
const ACCOUNT_TAGS = "NetLiquidation,TotalCashValue,BuyingPower,AvailableFunds,GrossPositionValue,ExcessLiquidity,$LEDGER:ALL";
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
// Order messages that aren't failures, e.g. 399 "order will be placed when the market opens".
const ORDER_NOTICES = new Set([399, 2109, 10349]);

function orderErrorText(code, error) {
  const text = String(error?.message ?? error ?? "");
  if (/read.?only/i.test(text)) return "TWS is in Read-Only API mode. Turn it off under API settings to send orders.";
  if (code === 201) return `IBKR rejected the order: ${text.replace(/^Order rejected - reason:\s*/i, "")}`;
  if (code === 202) return "The order was cancelled.";
  return text ? `IBKR: ${text}` : `IBKR error ${code}`;
}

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
    this.quoteAt = new Map(); // symbol -> time of the last quote tick
    this.barPrices = new Map(); // symbol -> { price, time } from historical bars
    this.quoteSilenceMs = QUOTE_SILENCE_MS;
    this.placedOrders = new Set(); // ids of orders this app sent; kept across reconnects
    this.nextOrderId = null;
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
    this.pnlSingleReqs = new Map(); // reqId -> position key
    this.nextPnlSingleReqId = PNL_SINGLE_REQ_BASE;
    this.nextExecReqId = EXEC_REQ_BASE;
    this.executions = new Map(); // execId -> executionView
    this.commissions = new Map(); // execId -> commission report
    this.orders = new Map(); // order key -> orderView
    this.pendingOrders = null; // collects a fresh list while reqAllOpenOrders runs
    this.activityDirty = false;
    this.activityTimer = null;
    this.contractReqs = new Map(); // reqId -> symbol, until the first answer
    this.nextContractReqId = CONTRACT_REQ_BASE;
    this.contractTimer = null;
    this.scans = new Map(); // reqId -> { rows, resolve, reject, timer }
    this.nextScanReqId = SCAN_REQ_BASE;
    this.snapshots = new Map(); // reqId -> { last, close, delayed, done }
    this.nextSnapshotReqId = SNAPSHOT_REQ_BASE;
    this.nameLookups = new Map(); // reqId -> done(name)
    this.nextNameReqId = NAME_REQ_BASE;
    this.nextOptionReqId = OPTION_REQ_BASE;
    this.optionQuoteMs = OPTION_QUOTE_MS;
    this.optionReqs = new Map(); // reqId -> option-chain request part, see getOptionChain()
    this.optionParams = new Map(); // symbol -> { at, conId, tradingClass, multiplier, expirations, strikes }
    this.locationCodes = null; // promise of market key -> scanner location code
    this.scannerParams = null; // resolver while reqScannerParameters runs
  }

  get supportsPortfolio() {
    return true;
  }

  get supportsHistory() {
    return true;
  }

  get supportsScanner() {
    return true;
  }

  get supportsActivity() {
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

    ib.on(EventName.nextValidId, (orderId) => {
      if (this.ib !== ib) return;
      // TWS sends the next free order id on connect and after reqIds().
      if (Number.isInteger(orderId)) this.nextOrderId = Math.max(this.nextOrderId ?? 0, orderId);
      if (this.ready) return;
      this.ready = true;
      this.resetBackoff();
      this.setStatus("live");
      ib.reqMarketDataType(MARKET_DATA_DELAYED_FALLBACK);
      this.symbols.forEach((symbol) => this.#request(symbol));
      ib.reqPositions();
      ib.reqAccountSummary(ACCOUNT_REQ_BASE, "All", ACCOUNT_TAGS);
      this.#refreshActivity();
      clearInterval(this.activityTimer);
      this.activityTimer = setInterval(() => this.#refreshActivity(), ACTIVITY_REFRESH_MS);
      clearInterval(this.contractTimer);
      this.contractTimer = setInterval(() => this.symbols.forEach((s) => this.#requestContract(s)), CONTRACT_REFRESH_MS);
      this.connectedAt = Date.now();
      clearInterval(this.barTimer);
      this.barTimer = setInterval(() => this.#pollBars(), BAR_POLL_MS);
      clearTimeout(this.firstBarPoll);
      this.firstBarPoll = setTimeout(() => this.#pollBars(), this.quoteSilenceMs);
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
      if (this.ib !== ib) return;
      // Ledger rows, one per currency (plus "BASE", the sum, which is skipped).
      if ((tag === "CashBalance" || tag === "ExchangeRate") && currency && currency !== "BASE") {
        const entry = this.#account(account);
        const field = tag === "CashBalance" ? "cashByCurrency" : "rates";
        entry[field] = { ...entry[field], [currency]: Number(value) };
        this.accountDirty = true;
        return;
      }
      if (!ACCOUNT_FIELDS[tag]) return;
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

    ib.on(EventName.pnlSingle, (reqId, pos, dailyPnL, unrealizedPnL, realizedPnL, value) => {
      if (this.ib !== ib) return;
      const position = this.positions.get(this.pnlSingleReqs.get(reqId));
      if (!position) return;
      const clean = (v) => (Number.isFinite(v) && Math.abs(v) < 1e300 ? v : null);
      position.dailyPnL = clean(dailyPnL);
      position.pnlValue = clean(value);
      this.portfolioDirty = true;
    });

    // Executions arrive for our requests and, live, with reqId -1.
    ib.on(EventName.execDetails, (reqId, contract, exec) => {
      if (this.ib !== ib || !exec?.execId) return;
      this.executions.set(exec.execId, executionView(contract, exec));
      this.activityDirty = true;
    });

    ib.on(EventName.execDetailsEnd, () => {
      if (this.ib !== ib) return;
      this.activityDirty = true;
    });

    ib.on(EventName.commissionReport, (report) => {
      if (this.ib !== ib || !report?.execId) return;
      this.commissions.set(report.execId, report);
      this.activityDirty = true;
    });

    ib.on(EventName.openOrder, (orderId, contract, order, orderState) => {
      if (this.ib !== ib) return;
      const view = orderView(contract, order, orderState);
      const key = order.permId ? `perm:${order.permId}` : `order:${orderId}`;
      if (view) {
        this.orders.set(key, view);
        this.pendingOrders?.set(key, view);
      } else {
        this.orders.delete(key);
        this.pendingOrders?.delete(key);
      }
      this.activityDirty = true;
    });

    ib.on(EventName.openOrderEnd, () => {
      if (this.ib !== ib || !this.pendingOrders) return;
      // Orders missing from the fresh list were filled or cancelled meanwhile.
      this.orders = this.pendingOrders;
      this.pendingOrders = null;
      this.activityDirty = true;
    });

    ib.on(EventName.orderStatus, (orderId, status, filled, remaining, avgFillPrice, permId) => {
      if (this.ib !== ib) return;
      if (this.placedOrders.has(orderId)) {
        this.emit("order-status", { orderId, status, filled: Number(filled), avgPrice: Number(avgFillPrice) });
      }
      const key = permId ? `perm:${permId}` : `order:${orderId}`;
      const order = this.orders.get(key);
      if (!order) return;
      if (isFinishedOrder(status)) this.orders.delete(key);
      else {
        order.status = status;
        order.filled = Number(filled) || 0;
      }
      this.activityDirty = true;
    });

    // Company name, industry and trading hours (with holidays) for each watchlist stock.
    ib.on(EventName.contractDetails, (reqId, details) => {
      if (this.ib !== ib) return;
      const lookup = this.nameLookups.get(reqId);
      if (lookup) {
        lookup({ name: niceCompanyName(details.longName), industry: details.industry || null, conId: details.contract?.conId ?? null });
        return;
      }
      const symbol = this.contractReqs.get(reqId);
      if (!symbol || !this.reqIds.has(symbol)) return;
      this.contractReqs.delete(reqId); // US symbols can match several listings; keep the first
      this.#setDetail(symbol, "company", {
        name: niceCompanyName(details.longName),
        industry: details.industry || null,
        category: details.category || null,
      });
      const hours = parseTradingHours(details.liquidHours, details.timeZoneId);
      if (hours) this.#setDetail(symbol, "hours", hours);
    });

    ib.on(EventName.contractDetailsEnd, (reqId) => {
      this.contractReqs.delete(reqId);
      this.nameLookups.get(reqId)?.(null);
    });

    ib.on(EventName.scannerParameters, (xml) => {
      this.scannerParams?.(xml);
    });

    ib.on(EventName.scannerData, (reqId, rank, details) => {
      const scan = this.scans.get(reqId);
      if (!scan || !details?.contract) return;
      scan.rows.push({ rank, conId: details.contract.conId, symbol: details.contract.symbol, currency: details.contract.currency });
    });

    ib.on(EventName.scannerDataEnd, (reqId) => {
      const scan = this.scans.get(reqId);
      if (!scan) return;
      this.#endScan(reqId);
      scan.resolve(scan.rows);
    });

    ib.on(EventName.tickSnapshotEnd, (reqId) => {
      this.snapshots.get(reqId)?.done();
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

    // Option chains: strikes and expirations, then quotes, greeks, volume and open interest.
    ib.on(EventName.securityDefinitionOptionParameter, (reqId, exchange, conId, tradingClass, multiplier, expirations, strikes) => {
      const req = this.optionReqs.get(reqId);
      if (req?.kind === "params") req.rows.push({ exchange, tradingClass, multiplier, expirations, strikes });
    });
    ib.on(EventName.securityDefinitionOptionParameterEnd, (reqId) => {
      const req = this.optionReqs.get(reqId);
      if (req?.kind === "params") req.done();
    });
    ib.on(EventName.tickSize, (reqId, field, value) => {
      if (this.ib === ib) this.#optionTick(reqId, field, value);
    });
    ib.on(EventName.tickGeneric, (reqId, field, value) => {
      if (this.ib === ib) this.#optionTick(reqId, field, value);
    });
    ib.on(EventName.tickOptionComputation, (reqId, field, _attrib, iv, delta, optPrice, _pv, gamma, vega, theta) => {
      const req = this.optionReqs.get(reqId);
      if (this.ib !== ib || req?.kind !== "quote") return;
      // Model values (13, delayed 83) are the steadiest; bid/ask/last ones fill in when there's no model.
      const model = field === 13 || field === 83;
      if (field >= 80) req.delayed = true;
      if (!model && req.c.delta !== null) return;
      const ok = (v) => Number.isFinite(v) && Math.abs(v) < 1e10;
      if (ok(iv) && iv > 0) req.c.iv = iv;
      if (ok(delta)) req.c.delta = delta;
      if (ok(gamma)) req.c.gamma = gamma;
      if (ok(vega)) req.c.vega = vega;
      if (ok(theta)) req.c.theta = theta;
      if (model && ok(optPrice) && optPrice > 0) req.c.model = optPrice;
    });

    ib.on(EventName.tickPrice, (reqId, field, value) => {
      if (this.ib === ib && this.#optionTick(reqId, field, value)) return;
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

  get supportsOptions() {
    return true;
  }

  get supportsOrders() {
    return true;
  }

  /**
   * Sends one limit order. Only ever called from ProposalBook.confirm(),
   * after the user clicked Send on a ticket that passed every check.
   * @returns {Promise<number>} the order id
   */
  async submitOrder({ kind = "stock", symbol, side, quantity, limitPrice, tif, account, ref, legs = null, multiplier = null }) {
    if (!this.ready || !Number.isInteger(this.nextOrderId)) throw new Error("Not connected to TWS.");
    const contract = kind === "option" ? await this.#optionOrderContract(symbol, legs, multiplier) : toIbkrContract(symbol);
    if (!contract) throw new Error("IBKR feed doesn't know this market.");
    if (!this.ready) throw new Error("Not connected to TWS.");
    const orderId = this.nextOrderId++;
    this.placedOrders.add(orderId);
    this.ib.placeOrder(orderId, contract, {
      action: side === "sell" ? "SELL" : "BUY",
      orderType: "LMT",
      totalQuantity: quantity,
      lmtPrice: limitPrice,
      tif,
      account,
      orderRef: ref,
      outsideRth: false,
      transmit: true,
    });
    return orderId;
  }

  /**
   * The contract for an option order: the option itself for one leg, or a
   * combo (BAG) of both legs for a spread, so they fill together.
   */
  async #optionOrderContract(symbol, legs, multiplier) {
    const underlying = toIbkrContract(symbol);
    if (!underlying || !Array.isArray(legs) || !legs.length) return null;
    const tradingClass = this.optionParams.get(symbol)?.tradingClass;
    const option = (l) => ({
      symbol: underlying.symbol, secType: "OPT", exchange: "SMART", currency: underlying.currency,
      lastTradeDateOrContractMonth: l.expiry, strike: l.strike, right: l.right, multiplier: String(multiplier || 100),
      ...(tradingClass ? { tradingClass } : {}),
    });
    if (legs.length === 1) return option(legs[0]);
    const infos = await Promise.all(legs.map((l) => this.#contractInfo(option(l))));
    if (infos.some((i) => !i?.conId)) throw new Error("TWS couldn't find one of the option contracts.");
    return {
      symbol: underlying.symbol, secType: "BAG", exchange: "SMART", currency: underlying.currency,
      comboLegs: legs.map((l, i) => ({ conId: infos[i].conId, ratio: 1, action: l.action === "sell" ? "SELL" : "BUY", exchange: "SMART" })),
    };
  }

  /** Cancels an order this app sent; other orders are left alone. */
  async cancelOrder(orderId) {
    if (!this.ready) throw new Error("Not connected to TWS.");
    if (!this.placedOrders.has(orderId)) throw new Error("This app didn't send that order.");
    this.ib.cancelOrder(orderId);
  }

  /**
   * Prices from 5-minute bars for stocks TWS sends no quotes for. Marked
   * delayed: a bar price can be up to a few minutes old.
   */
  async #pollBars() {
    if (!this.ready) return;
    const now = Date.now();
    for (const symbol of [...this.symbols]) {
      const quoted = this.quoteAt.get(symbol);
      if (quoted && now - quoted < this.quoteSilenceMs) continue;
      if (!quoted && now - (this.connectedAt ?? now) < this.quoteSilenceMs) continue;
      let bars;
      try {
        bars = await this.getHistory(symbol, "1D");
      } catch {
        continue;
      }
      const last = bars.at(-1);
      if (!last || !(last.c > 0) || !this.ready) continue;
      this.barPrices.set(symbol, { price: last.c, time: now });
      this.push({ symbol, price: last.c, time: now, currency: toIbkrContract(symbol).currency, delayed: true, isClose: false });
    }
  }

  /** The newest price for a symbol from quotes or bars, if any. */
  #knownBarPrice(symbol) {
    return this.barPrices.get(symbol)?.price ?? null;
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
    this.#requestContract(symbol);
  }

  #requestContract(symbol) {
    const contract = toIbkrContract(symbol);
    if (!contract || !this.ready) return;
    const reqId = this.nextContractReqId++;
    this.contractReqs.set(reqId, symbol);
    this.ib.reqContractDetails(reqId, contract);
  }

  /** Asks for recent executions and every open order of the account. */
  #refreshActivity() {
    if (!this.ready) return;
    this.ib.reqExecutions(this.nextExecReqId++, {});
    this.pendingOrders = new Map();
    this.ib.reqAllOpenOrders();
  }

  /**
   * Runs a market scan ("gainers", "losers", "active") on a market ("US",
   * "SIX", ...) and returns its top rows with name, last price and change.
   */
  async scan(kind, marketKey) {
    if (!this.ready) throw new Error("Connect to TWS or IB Gateway to use Discover.");
    const scanCode = ScanCode[SCANS[kind]?.scan];
    if (scanCode === undefined) throw new Error("Unknown list.");
    const codes = await this.#locationCodes();
    const locationCode = codes[marketKey];
    if (!locationCode) throw new Error("Unknown market.");

    const reqId = this.nextScanReqId++;
    const rows = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#endScan(reqId);
        reject(new Error("TWS didn't answer the scan in time. Try again in a moment."));
      }, SCAN_TIMEOUT_MS);
      this.scans.set(reqId, { rows: [], resolve, reject, timer });
      this.ib.reqScannerSubscription(
        reqId,
        { numberOfRows: SCAN_ROWS, instrument: "STK", locationCode, scanCode, abovePrice: marketKey === "US" ? 5 : 1 },
        [],
        []
      );
    });

    const top = rows.sort((a, b) => a.rank - b.rank).slice(0, SCAN_ROWS);
    return Promise.all(
      top.map(async (row) => {
        const [quote, info] = await Promise.all([this.#snapshot(row.conId), this.#contractInfo(row.conId)]);
        return {
          rank: row.rank + 1,
          symbol: scanSymbol(marketKey, row.symbol),
          name: info?.name ?? null,
          currency: row.currency,
          price: quote.last ?? quote.close,
          change: changePct(quote.last, quote.close),
          delayed: quote.delayed,
        };
      })
    );
  }

  #endScan(reqId) {
    const scan = this.scans.get(reqId);
    if (!scan) return;
    clearTimeout(scan.timer);
    this.scans.delete(reqId);
    try {
      this.ib?.cancelScannerSubscription(reqId);
    } catch {
      // connection already gone
    }
  }

  #scanError(code, error) {
    const text = String(error?.message ?? "");
    if (code === 162 || /subscri|permission/i.test(text)) {
      return "Your IBKR account has no market data for this market, which scans need.";
    }
    return `TWS couldn't run this scan: ${text || code}`;
  }

  /** Scanner location codes, read once from TWS's scanner parameters. */
  #locationCodes() {
    if (!this.locationCodes) {
      this.locationCodes = new Promise((resolve) => {
        const timer = setTimeout(() => finish(""), SCAN_PARAMS_TIMEOUT_MS);
        const finish = (xml) => {
          clearTimeout(timer);
          this.scannerParams = null;
          resolve(pickLocationCodes(locationsFromXml(xml)));
        };
        this.scannerParams = finish;
        this.ib.reqScannerParameters();
      });
    }
    return this.locationCodes;
  }

  /** One price snapshot: last and previous close, never left waiting. */
  #snapshot(conId) {
    return new Promise((resolve) => {
      const reqId = this.nextSnapshotReqId++;
      const entry = { last: null, close: null, delayed: false };
      const timer = setTimeout(() => entry.done(), SNAPSHOT_TIMEOUT_MS);
      entry.done = () => {
        clearTimeout(timer);
        this.snapshots.delete(reqId);
        resolve(entry);
      };
      this.snapshots.set(reqId, entry);
      this.ib.reqMktData(reqId, { conId, exchange: "SMART" }, "", true, false);
    });
  }

  /** Company name, industry and conId for a conId or a contract, or null. */
  #contractInfo(conIdOrContract) {
    return new Promise((resolve) => {
      const reqId = this.nextNameReqId++;
      const timer = setTimeout(() => done(null), SNAPSHOT_TIMEOUT_MS);
      const done = (info) => {
        clearTimeout(timer);
        this.nameLookups.delete(reqId);
        resolve(info);
      };
      this.nameLookups.set(reqId, done);
      const contract = typeof conIdOrContract === "object" ? conIdOrContract : { conId: conIdOrContract, exchange: "SMART" };
      this.ib.reqContractDetails(reqId, contract);
    });
  }

  /**
   * The option chain of one stock for one expiry: strikes near the price,
   * calls and puts with quotes, greeks, volume and open interest, plus the
   * stock's total option volume, open interest and volatility.
   * @returns {Promise<object>} see the demo feed for the shape
   */
  async getOptionChain(symbol, expiry = null, knownPrice = null) {
    if (!this.ready) throw new Error("Not connected to TWS.");
    const underlying = toIbkrContract(symbol);
    if (!underlying) throw new Error("IBKR feed doesn't know this market.");
    const params = await this.#optionParams(symbol, underlying);
    const expirations = futureExpirations(params.expirations);
    if (!expirations.length) throw new Error("No option expirations found for this stock.");
    const chosen = expirations.includes(expiry) ? expiry : expirations[0];

    // The stock's price: the one the app already has, else a snapshot.
    let price = Number.isFinite(knownPrice) && knownPrice > 0 ? knownPrice : null;
    if (!price) {
      const snap = await this.#snapshot(params.conId);
      price = snap?.last ?? snap?.close ?? null;
    }
    if (!price) price = this.#knownBarPrice(symbol);
    if (!price) {
      try {
        price = (await this.getHistory(symbol, "1D")).at(-1)?.c ?? null;
      } catch {
        price = null;
      }
    }
    if (!price) throw new Error("No price for this stock right now, so the strikes near it can't be chosen.");

    const strikes = strikesNear(params.strikes, price, 20, 0.2);
    const base = { symbol: underlying.symbol, secType: "OPT", exchange: "SMART", currency: underlying.currency, lastTradeDateOrContractMonth: chosen, multiplier: params.multiplier, tradingClass: params.tradingClass };
    const quotes = [];
    for (const strike of strikes) {
      for (const right of ["C", "P"]) {
        const id = this.nextOptionReqId++;
        const req = { kind: "quote", c: { strike, right, bid: null, ask: null, last: null, model: null, volume: null, openInterest: null, iv: null, delta: null, gamma: null, vega: null, theta: null }, delayed: false, noData: false, error: null };
        this.optionReqs.set(id, req);
        quotes.push([id, req]);
        this.ib.reqMktData(id, { ...base, strike, right }, "101", false, false);
      }
    }
    const statsId = this.nextOptionReqId++;
    const stats = { kind: "stats", callVolume: null, putVolume: null, callOpenInterest: null, putOpenInterest: null, iv: null, hv: null };
    this.optionReqs.set(statsId, stats);
    this.ib.reqMktData(statsId, { ...underlying, conId: params.conId }, "100,101,104,106", false, false);

    await new Promise((resolve) => setTimeout(resolve, this.optionQuoteMs));
    for (const [id] of quotes) {
      this.optionReqs.delete(id);
      if (this.ib) this.ib.cancelMktData(id);
    }
    this.optionReqs.delete(statsId);
    this.ib?.cancelMktData(statsId);

    const contracts = quotes.map(([, q]) => q.c).filter((c) => c.bid || c.ask || c.last || c.model || c.volume || c.openInterest);
    if (!contracts.length && quotes.length) {
      throw new Error("TWS sent no option prices. Option quotes need a market data subscription for options on your IBKR account (for US stocks: OPRA, in Client Portal under Settings → Market Data Subscriptions).");
    }
    const noData = quotes.length > 0 && quotes.every(([, q]) => q.noData);
    if (!contracts.length) {
      throw new Error(noData ? "Your IBKR account has no options market data (for US options: the OPRA subscription)." : "IBKR sent no option prices for this expiry. Try another one.");
    }
    return {
      symbol,
      currency: underlying.currency,
      price,
      multiplier: Number(params.multiplier) || 100,
      expirations,
      expiry: chosen,
      delayed: quotes.some(([, q]) => q.delayed),
      contracts,
      totals: { callVolume: stats.callVolume, putVolume: stats.putVolume, callOpenInterest: stats.callOpenInterest, putOpenInterest: stats.putOpenInterest },
      impliedVolatility: stats.iv,
      historicalVolatility: stats.hv,
      at: Date.now(),
    };
  }

  /** Expirations and strikes for a stock, kept an hour. */
  async #optionParams(symbol, underlying) {
    const cached = this.optionParams.get(symbol);
    if (cached && Date.now() - cached.at < OPTION_PARAMS_TTL_MS) return cached;
    const info = await this.#contractInfo(underlying);
    if (!info?.conId) throw new Error("TWS couldn't find this stock.");
    const rows = await new Promise((resolve, reject) => {
      const reqId = this.nextOptionReqId++;
      const req = { kind: "params", rows: [] };
      const finish = () => {
        clearTimeout(timer);
        this.optionReqs.delete(reqId);
      };
      const timer = setTimeout(() => {
        finish();
        reject(new Error("TWS didn't send the option chain in time."));
      }, SNAPSHOT_TIMEOUT_MS);
      req.done = () => {
        finish();
        resolve(req.rows);
      };
      req.fail = (error) => {
        finish();
        reject(error);
      };
      this.optionReqs.set(reqId, req);
      this.ib.reqSecDefOptParams(reqId, underlying.symbol, "", "STK", info.conId);
    });
    // SMART lists every strike and expiry across exchanges; use the main trading class.
    const smart = rows.filter((r) => r.exchange === "SMART");
    const pick = (smart.length ? smart : rows).sort((a, b) => b.expirations.length - a.expirations.length)[0];
    if (!pick) throw new Error("This stock has no listed options.");
    const params = { at: Date.now(), conId: info.conId, tradingClass: pick.tradingClass, multiplier: pick.multiplier || "100", expirations: [...pick.expirations], strikes: [...pick.strikes] };
    this.optionParams.set(symbol, params);
    return params;
  }

  /** Routes a tick for an option-chain request. Returns true when it was one. */
  #optionTick(reqId, field, value) {
    const req = this.optionReqs.get(reqId);
    if (!req) return false;
    if (!Number.isFinite(value) || value < 0 || value > 1e12) return true;
    if (req.kind === "quote") {
      const c = req.c;
      if (field >= 66) req.delayed = true;
      if (field === 1 || field === 66) c.bid = value || null;
      else if (field === 2 || field === 67) c.ask = value || null;
      else if (field === 4 || field === 68) c.last = value || null;
      else if ((field === 9 || field === 75) && !c.last) c.last = value || null;
      else if (field === 8 || field === 74) c.volume = Math.round(value);
      else if (field === 27 || field === 28 || field === 22) c.openInterest = Math.round(value);
    } else if (req.kind === "stats") {
      if (field === 29) req.callVolume = Math.round(value);
      else if (field === 30) req.putVolume = Math.round(value);
      else if (field === 27) req.callOpenInterest = Math.round(value);
      else if (field === 28) req.putOpenInterest = Math.round(value);
      else if (field === 24) req.iv = value;
      else if (field === 23) req.hv = value;
    }
    return true;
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
    if (this.activityDirty) {
      this.activityDirty = false;
      this.emit("activity", {
        trades: buildTrades(this.executions.values(), this.commissions),
        orders: [...this.orders.values()].map((o) => ({ ...o })),
      });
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
        if (existing.pnlReqId !== null) {
          this.pnlSingleReqs.delete(existing.pnlReqId);
          this.ib.cancelPnLSingle(existing.pnlReqId);
        }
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
        conId: contract.conId,
        symbol: contract.localSymbol || contract.symbol,
        secType: contract.secType,
        currency: contract.currency,
        quantity,
        avgCost,
        multiplier: Number(contract.multiplier) || 1,
        price: null,
        delayed: false,
        dailyPnL: null,
        pnlValue: null,
        pnlReqId: null,
        industry: null,
        name: null,
      });
      this.positionsByReq.set(reqId, key);
      // Industry for the allocation view; positions don't carry it.
      if (contract.conId) {
        this.#contractInfo(contract.conId).then((info) => {
          const position = this.positions.get(key);
          if (!info || !position) return;
          position.industry = info.industry;
          position.name = info.name;
          this.portfolioDirty = true;
        });
      }
      if (contract.conId && account) {
        const pnlReqId = this.nextPnlSingleReqId++;
        this.positions.get(key).pnlReqId = pnlReqId;
        this.pnlSingleReqs.set(pnlReqId, key);
        this.ib.reqPnLSingle(pnlReqId, account, "", contract.conId);
      }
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
    const snapshot = this.snapshots.get(reqId);
    if (snapshot) {
      if (LAST_TICKS.has(field)) snapshot.last = value;
      else if (CLOSE_TICKS.has(field)) snapshot.close = value;
      if (DELAYED_TICKS.has(field)) snapshot.delayed = true;
      return;
    }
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
    this.quoteAt.set(symbol, Date.now());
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
    const optionReq = this.optionReqs.get(reqId);
    if (optionReq) {
      if (optionReq.kind === "params") optionReq.fail(new Error(`TWS has no options for this stock: ${error?.message ?? code}`));
      else if (optionReq.kind === "quote") {
        // 354/10089/10090/10091/10167: no market data subscription for options; 200: no such contract.
        if (CODES.NOT_SUBSCRIBED.includes(code) || [10089, 10090, 10091].includes(code)) optionReq.noData = true;
        if (code !== 10167) optionReq.error = code;
      }
      return;
    }
    // Order ids and request ids are separate in TWS; errors for this app's orders come with the order id.
    if (this.placedOrders.has(reqId)) {
      if (!ORDER_NOTICES.has(code)) this.emit("order-error", { orderId: reqId, message: orderErrorText(code, error) });
      return;
    }
    if (this.contractReqs.delete(reqId)) return; // no details: keep the built-in hours
    if (this.nameLookups.has(reqId)) return this.nameLookups.get(reqId)(null);
    if (this.snapshots.has(reqId)) return this.snapshots.get(reqId).done();
    const scan = this.scans.get(reqId);
    if (scan) {
      this.#endScan(reqId);
      scan.reject(new Error(this.#scanError(code, error)));
      return;
    }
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
    clearInterval(this.barTimer);
    clearTimeout(this.firstBarPoll);
    this.barTimer = null;
    for (const req of [...this.optionReqs.values()]) req.fail?.(new Error("The connection to TWS was lost."));
    this.optionReqs.clear();
    clearInterval(this.activityTimer);
    this.activityTimer = null;
    clearInterval(this.contractTimer);
    this.contractTimer = null;
    this.contractReqs.clear();
    for (const [reqId, scan] of [...this.scans]) {
      clearTimeout(scan.timer);
      this.scans.delete(reqId);
      scan.reject(new Error("Lost the connection to TWS."));
    }
    for (const entry of [...this.snapshots.values()]) entry.done();
    for (const done of [...this.nameLookups.values()]) done(null);
    this.scannerParams?.("");
    this.locationCodes = null;
    this.pnlSingleReqs.clear();
    this.pendingOrders = null;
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
