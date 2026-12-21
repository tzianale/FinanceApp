import EventEmitter from "events";
import IbkrFeed from "./feeds/ibkr.mjs";
import DemoFeed from "./feeds/demo.mjs";
import DataStorage from "./datastorage.mjs";
import Stock from "./stock.mjs";
import { SYMBOL_PATTERN, normalizeSymbol } from "./symbol.mjs";
import { buildPortfolio, allocation } from "./portfolio.mjs";
import { recordValue, totalAccountValue, demoAccountLog } from "./accountlog.mjs";
import ProposalBook from "./trading/proposals.mjs";
import { chainSummary } from "./options.mjs";
import { VIEWS, HORIZONS, pickExpiries, shortlist, scoutContext } from "./scout.mjs";
import { normalizeLimits, isPaperAccount } from "./trading/guard.mjs";
import { toIbkrContract } from "./symbol.mjs";
import { describeOrderType, describeOrderStatus } from "./activity.mjs";
import { SCANS, DISCOVER_MARKETS } from "./scanner.mjs";
import { summaryDue, buildSummary, marketOfSymbol, marketOfCurrency, localDay } from "./summary.mjs";

const SCAN_CACHE_MS = 60_000;

const priceText = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
import { RANGES } from "./history.mjs";

const SAVE_INTERVAL_MS = 30000;

/**
 * Owns the watchlist, keeps it saved, and feeds it from the chosen price feed.
 *
 * Events:
 *  - "updated" (stocks: object[])  the watchlist or a price changed
 *  - "status"  (state: string)     connection state of the price feed
 *  - "portfolio" (portfolio)        positions changed, see getPortfolio()
 *  - "alert"   ({ symbol, kind, threshold, price, currency, dayChange })
 *  - "fill"    (trade)              an order filled since the app connected
 *  - "summary" ({ title, body })    once a day, after the followed markets close
 *  - "trading" (state)              order proposals or limits changed, see getTrading()
 */
export default class StockManager extends EventEmitter {
  /**
   * @param {{ demo?: boolean, Store }} options  Store: the settings file class, see DataStorage
   */
  constructor({ demo = false, Store } = {}) {
    super();
    this.demo = demo;
    this.storage = new DataStorage(demo ? "demo" : "config", { Store });
    this.stocks = this.storage.loadWatchlist();
    if (demo && this.stocks.length === 0) {
      this.stocks = ["AAPL", "MSFT", "NVDA", "SIX:NESN"].map((s) => new Stock(s));
    }
    this.status = "connecting";
    this.lastSave = 0;
    this.feed = null;
    this.rawPositions = null; // null until the feed has sent positions
    this.historyCache = new Map(); // "symbol|range" -> { at, bars }
    this.accounts = null; // account balances and daily P&L, once the feed sends them
    this.activity = null; // { trades, orders }, once the feed sends them
    this.scanCache = new Map(); // "kind|market" -> { at, rows: Promise }
    this.chainCache = new Map(); // "symbol|expiry" -> { at, chain: Promise }
    this.knownFills = null; // trade keys seen since connecting; null until the first list
    this.accountLog = this.storage.getValue("accountLog", { currency: null, entries: [] });
    this.proposals = new ProposalBook({
      storage: this.storage,
      context: (order) => this.#tradingContext(order),
      broker: () => (this.feed?.supportsOrders ? this.feed : null),
      simulated: demo,
    });
    this.proposals.on("change", (change) => this.emit("trading", { ...this.getTrading(), change }));
    this.accountLogSaved = 0;
    this.summaryTimer = setInterval(() => this.#checkSummary(), 60_000);
  }

  start() {
    this.#startFeed();
  }

  stop() {
    clearInterval(this.summaryTimer);
    if (!this.demo) this.storage.setValue("accountLog", this.accountLog);
    this.feed?.close();
    this.#save();
  }

  getAppPrefs() {
    return this.storage.getAppPrefs();
  }

  setAppPrefs(changes) {
    return this.storage.setAppPrefs(changes);
  }

  getSettings() {
    return { ...this.storage.getSettings(), demo: this.demo };
  }

  /**
   * @param {{ ibkr?: { host?: string, port?: number|string, clientId?: number|string } }} changes
   */
  updateSettings({ ibkr } = {}) {
    const current = this.storage.getSettings();
    const next = { ibkr: { ...current.ibkr } };
    if (ibkr) {
      const host = String(ibkr.host ?? "").trim();
      const port = Number(ibkr.port);
      const clientId = Number(ibkr.clientId);
      if (host) next.ibkr.host = host;
      if (Number.isInteger(port) && port > 0 && port < 65536) next.ibkr.port = port;
      if (Number.isInteger(clientId) && clientId >= 0) next.ibkr.clientId = clientId;
    }
    this.storage.setSettings(next);
    this.#startFeed();
    return this.getSettings();
  }

  /**
   * @returns {{ ok: true } | { ok: false, error: string }}
   */
  addStock(input) {
    const symbol = normalizeSymbol(input);
    if (!SYMBOL_PATTERN.test(symbol)) {
      return { ok: false, error: "Use a ticker like AAPL, or MARKET:TICKER like SIX:NESN." };
    }
    if (this.stocks.some((s) => s.symbol === symbol)) {
      return { ok: false, error: `${symbol} is already on your list.` };
    }
    this.stocks.push(new Stock(symbol));
    this.feed.subscribe(symbol);
    this.#changed();
    return { ok: true };
  }

  removeStock(symbol) {
    const before = this.stocks.length;
    this.stocks = this.stocks.filter((s) => s.symbol !== symbol);
    if (this.stocks.length === before) return;
    this.feed.unsubscribe(symbol);
    this.#changed();
  }

  /**
   * @param {string} symbol
   * @param {{ above?, below?, move?: number|string|null, extremes?: boolean } | null} alert
   */
  setAlert(symbol, alert) {
    const stock = this.stocks.find((s) => s.symbol === symbol);
    if (!stock) return { ok: false, error: "That stock isn't on your list." };
    const { above, below, move, extremes } = alert ?? {};
    const parse = (v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number(v));
    const a = parse(above);
    const b = parse(below);
    const m = parse(move);
    for (const v of [a, b]) {
      if (v !== null && !(Number.isFinite(v) && v > 0)) return { ok: false, error: "Enter prices above zero." };
    }
    if (m !== null && !(Number.isFinite(m) && m > 0 && m < 100)) {
      return { ok: false, error: "Enter a move between 0 and 100 percent." };
    }
    if (a !== null && b !== null && b >= a) {
      return { ok: false, error: "The low price must be below the high price." };
    }
    const any = a !== null || b !== null || m !== null || extremes === true;
    stock.setAlert(any ? { above: a, below: b, move: m, extremes: extremes === true } : null);
    this.#changed();
    return { ok: true };
  }

  /**
   * Price history for the chart, cached per range so switching back is instant.
   * @returns {Promise<{ ok: true, bars: object[], range: string, source: string, currency: string|null }
   *                   | { ok: false, error: string }>}
   */
  async getHistory(symbol, range) {
    if (!RANGES[range]) return { ok: false, error: "Unknown chart range." };
    const stock = this.stocks.find((s) => s.symbol === symbol);
    if (!stock) return { ok: false, error: "That stock isn't on your list." };
    const feed = this.feed;
    if (!feed?.supportsHistory) return { ok: false, error: "This price feed has no price history." };

    const key = `${symbol}|${range}`;
    const cached = this.historyCache.get(key);
    let bars = cached && Date.now() - cached.at < RANGES[range].cacheMs ? cached.bars : null;
    if (!bars) {
      try {
        bars = await feed.getHistory(symbol, range);
      } catch (error) {
        return { ok: false, error: error.message };
      }
      if (feed !== this.feed) return { ok: false, error: "The price feed changed. Try again." };
      this.historyCache.set(key, { at: Date.now(), bars });
    }
    return { ok: true, bars, range, source: this.#sourceName(), currency: stock.currency };
  }

  #sourceName() {
    return this.demo ? "Demo data" : "Interactive Brokers";
  }

  /**
   * Finds stocks by ticker or company name, marking the ones already on the list.
   * @returns {Promise<{ ok: true, results: object[] } | { ok: false, error: string }>}
   */
  async searchSymbols(query) {
    const q = String(query ?? "").trim();
    if (!q || q.length > 40) return { ok: true, results: [] };
    try {
      const results = await this.feed.searchSymbols(q);
      const onList = new Set(this.stocks.map((s) => s.symbol));
      return { ok: true, results: results.slice(0, 12).map((r) => ({ ...r, onList: onList.has(r.symbol) })) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /**
   * Discover page: a market scan, cached for a minute per list and market
   * because IBKR limits how often scanners may run.
   */
  async scanMarket(kind, market) {
    if (!SCANS[kind] || !DISCOVER_MARKETS.some((m) => m.key === market)) return { ok: false, error: "Unknown list or market." };
    if (!this.feed?.supportsScanner) return { ok: false, error: "Discover needs Interactive Brokers." };
    const key = `${kind}|${market}`;
    let entry = this.scanCache.get(key);
    if (!entry || Date.now() - entry.at > SCAN_CACHE_MS) {
      entry = { at: Date.now(), rows: this.feed.scan(kind, market) };
      this.scanCache.set(key, entry);
    }
    try {
      const rows = await entry.rows;
      const onList = new Set(this.stocks.map((s) => s.symbol));
      return { ok: true, at: entry.at, results: rows.filter((r) => r.symbol).map((r) => ({ ...r, onList: onList.has(r.symbol) })) };
    } catch (error) {
      this.scanCache.delete(key); // let the next try run again
      return { ok: false, error: error.message };
    }
  }

  getPortfolio() {
    const supported = Boolean(this.feed?.supportsPortfolio);
    const accounts = this.accounts ?? [];
    const activity = {
      supported: Boolean(this.feed?.supportsActivity),
      loaded: this.activity !== null,
      trades: this.activity?.trades ?? [],
      orders: (this.activity?.orders ?? []).map((o) => ({
        ...o,
        orderText: describeOrderType(o, (v) => priceText.format(v)),
        statusText: describeOrderStatus(o.status),
      })),
    };
    if (!supported || this.rawPositions === null) {
      return { supported, loaded: false, demo: this.demo, positions: [], totals: [], baseTotal: null, accounts, activity };
    }
    const built = buildPortfolio(this.rawPositions, accounts);
    return {
      supported, loaded: true, demo: this.demo, accounts, activity, ...built,
      allocation: allocation(built.positions, accounts),
      accountHistory: this.#accountHistory(),
    };
  }

  getStocks() {
    return this.stocks.map((s) => s.toView());
  }

  #startFeed() {
    this.feed?.close();
    this.feed?.removeAllListeners();
    const settings = this.storage.getSettings();
    const symbols = this.stocks.map((s) => s.symbol);
    this.stocks.forEach((s) => s.setError(null));

    this.feed = this.demo ? new DemoFeed({}, symbols) : new IbkrFeed(settings.ibkr, symbols);
    this.rawPositions = null;
    this.accounts = null;
    this.activity = null;
    this.knownFills = null;
    this.historyCache.clear();
    this.scanCache.clear();
    this.chainCache.clear();
    this.emit("portfolio", this.getPortfolio());

    this.feed.on("status", (state) => {
      this.status = state;
      this.emit("status", state);
    });
    this.feed.on("trades", (trades) => this.#applyTrades(trades));
    this.feed.on("symbol-error", ({ symbol, message }) => {
      const stock = this.stocks.find((s) => s.symbol === symbol);
      if (stock) {
        stock.setError(message);
        this.emit("updated", this.getStocks());
      }
    });
    this.feed.on("reference", ({ symbol, prevClose }) => {
      const stock = this.stocks.find((s) => s.symbol === symbol);
      if (stock) {
        stock.setPrevClose(prevClose);
        this.emit("updated", this.getStocks());
      }
    });
    this.feed.on("details", (bySymbol) => {
      for (const stock of this.stocks) {
        if (bySymbol[stock.symbol]) stock.details = bySymbol[stock.symbol];
      }
      this.emit("updated", this.getStocks());
    });
    this.feed.on("account", (accounts) => {
      this.accounts = accounts;
      this.#recordAccountValue(accounts);
      if (this.rawPositions !== null) this.emit("portfolio", this.getPortfolio());
    });
    this.feed.on("order-status", (s) => this.proposals.update(s));
    this.feed.on("order-error", (e) => this.proposals.fail(e));
    this.feed.on("activity", (activity) => {
      this.activity = activity;
      this.#noticeFills(activity.trades);
      this.emit("portfolio", this.getPortfolio());
    });
    this.feed.on("portfolio", (positions) => {
      this.rawPositions = positions;
      this.emit("portfolio", this.getPortfolio());
    });
    this.feed.connect();
    this.emit("updated", this.getStocks());
  }

  /**
   * New fills since the app connected become "fill" events. The first list
   * only sets the baseline, so restarting doesn't replay old trades.
   * Keyed by order and size, so later partial fills report the new total.
   */
  #noticeFills(trades) {
    const keys = trades.map((t) => `${t.key}|${t.shares}`);
    if (this.knownFills === null) {
      this.knownFills = new Set(keys);
      return;
    }
    trades.forEach((trade, i) => {
      if (this.knownFills.has(keys[i])) return;
      this.knownFills.add(keys[i]);
      this.emit("fill", trade);
    });
  }

  /**
   * A stock's option chain for one expiry (the nearest when none is given),
   * kept a minute because IBKR limits how many quotes may stream at once.
   */
  async getOptionChain(symbol, expiry = null) {
    const s = String(symbol ?? "").trim().toUpperCase();
    if (!/^([A-Z]{2,5}:)?[A-Z0-9.]{1,12}$/.test(s)) return { ok: false, error: "Enter a stock symbol." };
    if (!this.feed?.supportsOptions) return { ok: false, error: "Option chains need Interactive Brokers." };
    const exp = expiry && /^\d{8}$/.test(expiry) ? expiry : null;
    const key = `${s}|${exp ?? "next"}`;
    let entry = this.chainCache.get(key);
    if (!entry || Date.now() - entry.at > 60_000) {
      const known = this.stocks.find((x) => x.symbol === s)?.price ?? null;
      entry = { at: Date.now(), chain: this.feed.getOptionChain(s, exp, known) };
      this.chainCache.set(key, entry);
    }
    try {
      const chain = await entry.chain;
      return { ok: true, chain: { ...chain, summary: chainSummary(chain.contracts) } };
    } catch (error) {
      this.chainCache.delete(key);
      return { ok: false, error: error.message };
    }
  }

  /** The account orders go to: the only one, or the only paper account among several. */
  #tradingAccount() {
    const accounts = (this.accounts ?? []).filter((a) => a.id);
    if (accounts.length <= 1) return accounts[0] ?? null;
    const paper = accounts.filter((a) => isPaperAccount(a.id));
    return paper.length === 1 ? paper[0] : accounts[0];
  }

  /** Positions in the same stock as an app symbol, in one account. */
  #positionsOf(symbol, accountId) {
    const contract = toIbkrContract(symbol);
    if (!contract) return [];
    return (this.rawPositions ?? []).filter(
      (p) => p.account === accountId && p.secType === "STK" && p.currency === contract.currency && p.symbol.replace(" ", ".") === contract.symbol.replace(" ", ".")
    );
  }

  /** What the guard needs to judge an order; see checkOrder() and checkOptionOrder(). */
  async #tradingContext(order) {
    if (order.kind === "option") return this.#optionContext(order);
    const account = this.#tradingAccount();
    const stock = this.stocks.find((s) => s.symbol === order.symbol);
    const positions = account ? this.#positionsOf(order.symbol, account.id) : [];
    let price = null;
    if (stock?.price) price = { value: stock.price, currency: stock.currency, updatedAt: stock.updatedAt };
    else if (positions[0]?.price) price = { value: positions[0].price, currency: positions[0].currency, updatedAt: Date.now() };
    return {
      limits: this.getTradingLimits(),
      account: account ? { id: account.id, currency: account.currency, rates: account.rates ?? {} } : null,
      price,
      held: positions.reduce((sum, p) => sum + p.quantity, 0),
      allowed: Boolean(stock) || positions.length > 0,
    };
  }

  async #optionContext(order) {
    const stockCtx = await this.#tradingContext({ ...order, kind: "stock" });
    const result = await this.getOptionChain(order.symbol, order.legs[0].expiry);
    const chain = result.ok ? result.chain : null;
    const quotes = chain
      ? order.legs.map((l) => chain.contracts.find((c) => c.strike === l.strike && c.right === l.right) ?? null)
      : null;
    return {
      limits: stockCtx.limits,
      account: stockCtx.account,
      allowed: stockCtx.allowed,
      held: stockCtx.held,
      quotes,
      quotesAt: chain?.at ?? 0,
      currency: chain?.currency ?? toIbkrContract(order.symbol)?.currency ?? null,
      multiplier: chain?.multiplier ?? 100,
    };
  }

  /**
   * Options Scout: candidate trades for a view on a stock, priced from the
   * chains nearest the horizon. maxRisk is in the account's base currency.
   */
  async scoutOptions({ symbol, view, horizon, maxRisk } = {}) {
    if (!VIEWS.includes(view)) return { ok: false, error: "Choose up, down or sideways." };
    const days = HORIZONS[horizon];
    if (!days) return { ok: false, error: "Choose a time frame." };
    const risk = Number(maxRisk);
    if (!(risk > 0)) return { ok: false, error: "Enter the most you're willing to lose, above zero." };
    const first = await this.getOptionChain(symbol);
    if (!first.ok) return first;
    const expiries = pickExpiries(first.chain.expirations, days);
    if (!expiries.length) return { ok: false, error: "No expiries near that time frame." };
    const chains = [];
    for (const expiry of expiries) {
      const r = expiry === first.chain.expiry ? first : await this.getOptionChain(symbol, expiry);
      if (r.ok) chains.push(r.chain);
    }
    if (!chains.length) return { ok: false, error: "Couldn't load the option chains." };

    // The budget is in the base currency; the options trade in the stock's.
    const account = this.#tradingAccount();
    const currency = chains[0].currency;
    const rate = !account?.currency || account.currency === currency ? 1 : account.rates?.[currency];
    if (!(rate > 0)) return { ok: false, error: `Can't convert ${account?.currency} to ${currency}.` };
    const s = chains[0].symbol;
    const sharesHeld = account ? this.#positionsOf(s, account.id).reduce((sum, p) => sum + p.quantity, 0) : 0;
    // Never suggest what the order limits would refuse.
    const limits = this.getTradingLimits();
    const room = Math.max(0, Math.min(limits.maxOrderValue, limits.maxDayValue - this.proposals.sentToday()));
    const budget = Math.min(risk, room);
    const capped = budget < risk ? `Sized to ${Math.round(budget).toLocaleString("en-US")} ${account?.currency ?? currency}, what your order limits in Settings allow.` : null;
    const candidates = budget > 0 ? shortlist(chains, { view, maxRisk: budget / rate, sharesHeld }, 6) : [];
    return {
      ok: true,
      capped,
      request: { symbol: s, view, horizon, days, maxRisk: budget, baseCurrency: account?.currency ?? currency },
      context: { ...scoutContext(chains[0], days), sharesHeld, expiries },
      candidates,
    };
  }

  /** The trading account's base currency, or null before IBKR reports it. */
  baseCurrency() {
    return this.#tradingAccount()?.currency ?? null;
  }

  /** An amount in the account's base currency; unchanged when no rate is known. */
  toBase(value, currency) {
    const account = this.#tradingAccount();
    if (!account?.currency || !currency || account.currency === currency) return value;
    const rate = account.rates?.[currency];
    return rate > 0 ? value * rate : value;
  }

  getTradingLimits() {
    return normalizeLimits(this.storage.getValue("tradingLimits", {}));
  }

  setTradingLimits(changes) {
    const limits = normalizeLimits(changes, this.getTradingLimits());
    this.storage.setValue("tradingLimits", limits);
    this.emit("trading", this.getTrading());
    return this.getTrading();
  }

  getTrading() {
    const account = this.#tradingAccount();
    return {
      supported: Boolean(this.feed?.supportsOrders),
      demo: this.demo,
      limits: this.getTradingLimits(),
      account: account ? { id: account.id, currency: account.currency, paper: isPaperAccount(account.id) } : null,
      sentToday: this.proposals.sentToday(),
      proposals: this.proposals.all(),
    };
  }

  /** A source (Claude, later the user's bots) proposes an order. Nothing is sent. */
  proposeOrder(source, input) {
    return this.proposals.propose(source, input);
  }

  /** The user confirmed a ticket. */
  confirmProposal(id) {
    return this.proposals.confirm(String(id));
  }

  declineProposal(id) {
    return this.proposals.decline(String(id));
  }

  cancelProposal(id) {
    return this.proposals.cancel(String(id));
  }

  /** Keeps one account value per day; written to disk at most every 10 minutes. */
  #recordAccountValue(accounts) {
    const total = totalAccountValue(accounts);
    if (!total || this.demo) return;
    const day = localDay(Date.now());
    // A change of base currency starts a new log rather than mixing currencies.
    const entries = this.accountLog.currency === total.currency ? this.accountLog.entries : [];
    const isNewDay = entries.at(-1)?.day !== day;
    this.accountLog = { currency: total.currency, entries: recordValue(entries, day, total.value) };
    if (isNewDay || Date.now() - this.accountLogSaved > 10 * 60_000) {
      this.storage.setValue("accountLog", this.accountLog);
      this.accountLogSaved = Date.now();
    }
  }

  /** The account value log; the demo gets a made-up year. */
  #accountHistory() {
    if (this.demo) {
      const total = totalAccountValue(this.accounts ?? []);
      return total ? { currency: total.currency, entries: demoAccountLog(total.value, localDay(Date.now())) } : { currency: null, entries: [] };
    }
    return this.accountLog;
  }

  /** Sends the end-of-day summary once, after the last followed market closes. */
  #checkSummary(now = Date.now()) {
    if (!this.feed) return;
    const keys = this.stocks.map((s) => marketOfSymbol(s.symbol));
    for (const p of this.rawPositions ?? []) {
      const key = p.secType === "STK" ? marketOfCurrency(p.currency) : null;
      if (key) keys.push(key);
    }
    const hours = {};
    for (const stock of this.stocks) {
      const key = marketOfSymbol(stock.symbol);
      if (!hours[key] && stock.details?.hours) hours[key] = stock.details.hours;
    }
    if (!summaryDue(now, keys, hours, this.storage.getValue("lastSummaryDay"))) return;
    this.storage.setValue("lastSummaryDay", localDay(now));
    const summary = buildSummary({ stocks: this.getStocks(), accounts: this.accounts ?? [] });
    if (summary) this.emit("summary", summary);
  }

  #applyTrades(trades) {
    let changed = false;
    for (const trade of trades) {
      const stock = this.stocks.find((s) => s.symbol === trade.symbol);
      if (stock) {
        for (const { kind, threshold } of stock.update(trade)) {
          this.emit("alert", {
            symbol: stock.symbol, kind, threshold, price: stock.price, currency: stock.currency, dayChange: stock.dayChange,
          });
        }
        changed = true;
      }
    }
    if (!changed) return;
    this.emit("updated", this.getStocks());
    // Prices change constantly; write them to disk at most every 30 s.
    if (Date.now() - this.lastSave > SAVE_INTERVAL_MS) this.#save();
  }

  #changed() {
    this.#save();
    this.emit("updated", this.getStocks());
  }

  #save() {
    this.storage.saveWatchlist(this.stocks);
    this.lastSave = Date.now();
  }
}
