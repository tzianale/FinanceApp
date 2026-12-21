import Store from "electron-store";
import { safeStorage } from "electron";
import Stock from "./stock.mjs";

// TWS paper trading port; IB Gateway uses 4002 (paper) and 4001 (live), TWS live 7496.
export const DEFAULT_IBKR = { host: "127.0.0.1", port: 7497, clientId: 17 };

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
