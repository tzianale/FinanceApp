import PriceFeed from "./feed.mjs";

// Rough starting points so the demo looks plausible. Not real quotes.
const SEED_PRICES = {
  AAPL: 230, MSFT: 420, NVDA: 130, TSLA: 250, AMZN: 190, GOOGL: 170, META: 560,
  "SIX:NESN": 80, "SIX:ROG": 260, "SIX:UBSG": 27,
};
const CURRENCIES = { SIX: "CHF", LSE: "GBP", XETRA: "EUR", TSE: "JPY" };

/**
 * Offline feed with simulated prices, used by `npm run demo`.
 * Behaves like the real feeds, so the rest of the app cannot tell the difference.
 */
export default class DemoFeed extends PriceFeed {
  constructor(_settings, symbols = [], options = {}) {
    super(symbols, { flushInterval: 1500, ...options });
    this.prices = new Map();
  }

  connect() {
    this.setStatus("demo");
    this.#tick();
    this.flush();
    this.tickTimer = setInterval(() => this.#tick(), this.flushInterval);
    this.startFlushing();
  }

  onUnsubscribe(symbol) {
    this.prices.delete(symbol);
  }

  close() {
    super.close();
    clearInterval(this.tickTimer);
  }

  #tick() {
    for (const symbol of this.symbols) {
      const last = this.prices.get(symbol) ?? SEED_PRICES[symbol] ?? 20 + Math.random() * 180;
      // Small random walk, about ±0.4% per tick.
      const price = Math.max(0.01, last * (1 + (Math.random() - 0.5) * 0.008));
      this.prices.set(symbol, price);
      const prefix = symbol.includes(":") ? symbol.split(":")[0] : "";
      this.push({ symbol, price, time: Date.now(), currency: CURRENCIES[prefix] ?? "USD" });
    }
  }
}
