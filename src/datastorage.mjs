import Conf from "conf";
import Stock from "./stock.mjs";

/**
 * A store class that keeps its JSON files in `dir` (the same format electron-store
 * writes), for running without Electron.
 */
export function fileStore(dir) {
  return class FileStore extends Conf {
    constructor({ name, ...options }) {
      super({ ...options, cwd: dir, configName: name, projectName: "firn" });
    }
  };
}

// TWS paper trading port; IB Gateway uses 4002 (paper) and 4001 (live), TWS live 7496.
export const DEFAULT_IBKR = { host: "127.0.0.1", port: 7497, clientId: 17 };

// closeToTray: closing the window keeps the app (and alerts) running in the tray.
// trayHintShown: whether the "still running in the tray" notice was shown once.
// notifyFills: a notification when an order fills. dailySummary: one after the markets close.
export const DEFAULT_APP_PREFS = {
  closeToTray: true, openAtLogin: false, trayHintShown: false, notifyFills: true, dailySummary: true,
};

/**
 * Persists the watchlist, the IBKR connection settings and app preferences.
 */
export default class DataStorage {
  /**
   * @param {string} name  Store file name; the demo uses its own file.
   * @param {{ Store: new (options: object) => object }} options  electron-store, or fileStore(dir)
   */
  constructor(name = "config", { Store } = {}) {
    if (!Store) throw new Error("DataStorage needs a Store class.");
    // Balances and orders: readable by this user only.
    this.store = new Store({ name, configFileMode: 0o600 });
    this.#migrateLegacyData();
  }

  /** @returns {Stock[]} */
  loadWatchlist() {
    const saved = this.store.get("watchlist", []);
    return saved
      .filter((s) => s && typeof s.symbol === "string")
      .map(
        (s) =>
          new Stock(s.symbol, {
            price: s.price ?? null,
            updatedAt: s.updatedAt ?? null,
            currency: s.currency ?? null,
            alert: s.alert ?? null,
          })
      );
  }

  /** @param {Stock[]} stocks */
  saveWatchlist(stocks) {
    this.store.set("watchlist", stocks.map((s) => s.toStored()));
  }

  /** @returns {{ ibkr: { host: string, port: number, clientId: number } }} */
  getSettings() {
    const saved = this.store.get("settings", {});
    return { ibkr: { ...DEFAULT_IBKR, ...saved.ibkr } };
  }

  setSettings(settings) {
    this.store.set("settings", settings);
  }

  /** App behaviour, separate from the price feed so changing it doesn't reconnect. */
  getAppPrefs() {
    return { ...DEFAULT_APP_PREFS, ...this.store.get("appPrefs", {}) };
  }

  setAppPrefs(changes) {
    const next = { ...this.getAppPrefs() };
    for (const key of Object.keys(DEFAULT_APP_PREFS)) {
      if (typeof changes?.[key] === "boolean") next[key] = changes[key];
    }
    this.store.set("appPrefs", next);
    return next;
  }

  /** Small values the app keeps for itself, like the day the last summary went out. */
  getValue(key, fallback = null) {
    return this.store.get(`values.${key}`, fallback);
  }

  setValue(key, value) {
    this.store.set(`values.${key}`, value);
  }

  /** Moves data saved by version 1.0 into the current layout. */
  #migrateLegacyData() {
    const symbols = this.store.get("usedsymbols");
    if (Array.isArray(symbols) && !this.store.has("watchlist")) {
      const oldStocks = this.store.get("stocks", []);
      const watchlist = symbols.map((symbol) => {
        const old = oldStocks.find((s) => s.symbol === symbol);
        const price = old ? parseFloat(old.price) : NaN;
        return { symbol, price: Number.isFinite(price) ? price : null, updatedAt: null, currency: "USD" };
      });
      this.store.set("watchlist", watchlist);
    }
    this.store.delete("usedsymbols");
    this.store.delete("stocks");
    // Finnhub was removed in 1.5: forget its key and the feed choice.
    for (const key of ["apikey", "apiKey", "apiKeyEncrypted"]) this.store.delete(key);
    const settings = this.store.get("settings");
    if (settings && "provider" in settings) {
      delete settings.provider;
      this.store.set("settings", settings);
    }
  }
}
