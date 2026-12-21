import Store from "electron-store";
import { safeStorage } from "electron";
import Stock from "./stock.mjs";

// TWS paper trading port; IB Gateway uses 4002 (paper) and 4001 (live), TWS live 7496.
export const DEFAULT_IBKR = { host: "127.0.0.1", port: 7497, clientId: 17 };

// closeToTray: closing the window keeps the app (and alerts) running in the tray.
// trayHintShown: whether the "still running in the tray" notice was shown once.
export const DEFAULT_APP_PREFS = { closeToTray: true, openAtLogin: false, trayHintShown: false };

/**
 * Persists the watchlist, the price feed settings and the Finnhub API key.
 * The key is encrypted with the OS keychain when one is available.
 */
export default class DataStorage {
  /**
   * @param {string} name  Store file name; the demo uses its own file.
   */
  constructor(name = "config") {
    this.store = new Store({ name });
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

  /** @returns {{ provider: "ibkr" | "finnhub", ibkr: { host: string, port: number, clientId: number } }} */
  getSettings() {
    const saved = this.store.get("settings", {});
    return {
      provider: saved.provider === "finnhub" ? "finnhub" : "ibkr",
      ibkr: { ...DEFAULT_IBKR, ...saved.ibkr },
    };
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

  getAPIKey() {
    const encrypted = this.store.get("apiKeyEncrypted");
    if (encrypted && safeStorage.isEncryptionAvailable()) {
      try {
        return safeStorage.decryptString(Buffer.from(encrypted, "base64"));
      } catch {
        return "";
      }
    }
    return this.store.get("apiKey", "");
  }

  setAPIKey(key) {
    if (safeStorage.isEncryptionAvailable()) {
      this.store.set("apiKeyEncrypted", safeStorage.encryptString(key).toString("base64"));
      this.store.delete("apiKey");
    } else {
      this.store.set("apiKey", key);
    }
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
    const oldKey = this.store.get("apikey");
    if (typeof oldKey === "string" && oldKey) this.setAPIKey(oldKey);
    this.store.delete("usedsymbols");
    this.store.delete("stocks");
    this.store.delete("apikey");
  }
}
