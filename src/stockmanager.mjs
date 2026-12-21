import EventEmitter from "events";
import IbkrFeed from "./feeds/ibkr.mjs";
import FinnhubFeed from "./feeds/finnhub.mjs";
import DemoFeed from "./feeds/demo.mjs";
import DataStorage from "./datastorage.mjs";
import Stock from "./stock.mjs";
import { SYMBOL_PATTERN, normalizeSymbol } from "./symbol.mjs";

const SAVE_INTERVAL_MS = 30000;

/**
 * Owns the watchlist, keeps it saved, and feeds it from the chosen price feed.
 *
 * Events:
 *  - "updated" (stocks: object[])  the watchlist or a price changed
 *  - "status"  (state: string)     connection state of the price feed
 */
export default class StockManager extends EventEmitter {
  /**
   * @param {{ demo?: boolean }} options
   */
  constructor({ demo = false } = {}) {
    super();
    this.demo = demo;
    this.storage = new DataStorage(demo ? "demo" : "config");
    this.stocks = this.storage.loadWatchlist();
    if (demo && this.stocks.length === 0) {
      this.stocks = ["AAPL", "MSFT", "NVDA", "SIX:NESN"].map((s) => new Stock(s));
    }
    this.status = "connecting";
    this.lastSave = 0;
    this.feed = null;
  }

  start() {
    this.#startFeed();
  }

  stop() {
    this.feed?.close();
    this.#save();
  }

  getSettings() {
    return { ...this.storage.getSettings(), hasKey: Boolean(this.storage.getAPIKey()), demo: this.demo };
  }

  /**
   * @param {{ provider?: string, ibkr?: object, apiKey?: string }} changes
   */
  updateSettings({ provider, ibkr, apiKey } = {}) {
    const current = this.storage.getSettings();
    const next = {
      provider: provider === "finnhub" || provider === "ibkr" ? provider : current.provider,
      ibkr: { ...current.ibkr },
    };
    if (ibkr) {
      const host = String(ibkr.host ?? "").trim();
      const port = Number(ibkr.port);
      const clientId = Number(ibkr.clientId);
      if (host) next.ibkr.host = host;
      if (Number.isInteger(port) && port > 0 && port < 65536) next.ibkr.port = port;
      if (Number.isInteger(clientId) && clientId >= 0) next.ibkr.clientId = clientId;
    }
    this.storage.setSettings(next);
    if (typeof apiKey === "string" && apiKey.trim()) this.storage.setAPIKey(apiKey.trim());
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

  getStocks() {
    return this.stocks.map((s) => s.toView());
  }

  #startFeed() {
    this.feed?.close();
    this.feed?.removeAllListeners();
    const settings = this.storage.getSettings();
    const symbols = this.stocks.map((s) => s.symbol);
    this.stocks.forEach((s) => s.setError(null));

    if (this.demo) this.feed = new DemoFeed({}, symbols);
    else if (settings.provider === "finnhub") this.feed = new FinnhubFeed({ apiKey: this.storage.getAPIKey() }, symbols);
    else this.feed = new IbkrFeed(settings.ibkr, symbols);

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
    this.feed.connect();
    this.emit("updated", this.getStocks());
  }

  #applyTrades(trades) {
    let changed = false;
    for (const trade of trades) {
      const stock = this.stocks.find((s) => s.symbol === trade.symbol);
      if (stock) {
        stock.update(trade);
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
