import PriceFeed from "./feed.mjs";
import { demoBars } from "../history.mjs";

// Rough starting points so the demo looks plausible. Not real quotes.
const SEED_PRICES = {
  AAPL: 230, MSFT: 420, NVDA: 130, TSLA: 250, AMZN: 190, GOOGL: 170, META: 560,
  "SIX:NESN": 80, "SIX:ROG": 260, "SIX:UBSG": 27,
};
const CURRENCIES = { SIX: "CHF", LSE: "GBP", XETRA: "EUR", TSE: "JPY" };

// A made-up account for the Portfolio page.
const DEMO_POSITIONS = [
  { symbol: "AAPL", quantity: 25, avgCost: 182.4 },
  { symbol: "NVDA", quantity: 40, avgCost: 96.1 },
  { symbol: "MSFT", quantity: 10, avgCost: 431.0 },
  { symbol: "SIX:NESN", quantity: 60, avgCost: 88.5 },
  { symbol: "SIX:UBSG", quantity: 150, avgCost: 21.8 },
];

const currencyOf = (symbol) => CURRENCIES[symbol.includes(":") ? symbol.split(":")[0] : ""] ?? "USD";

/**
 * Offline feed with simulated prices, used by `npm run demo`.
 * Behaves like the real feeds, so the rest of the app cannot tell the difference.
 */
export default class DemoFeed extends PriceFeed {
  constructor(_settings, symbols = [], options = {}) {
    super(symbols, { flushInterval: 1500, ...options });
    this.prices = new Map();
    this.prevCloses = new Map();
  }

  get supportsPortfolio() {
    return true;
  }

  get supportsHistory() {
    return true;
  }

  async getHistory(symbol, range) {
    return demoBars(symbol, range, this.#price(symbol));
  }

  connect() {
    this.setStatus("demo");
    this.symbols.forEach((symbol) => this.#sendReference(symbol));
    this.#tick();
    this.flush();
    this.tickTimer = setInterval(() => this.#tick(), this.flushInterval);
    this.startFlushing();
  }

  onSubscribe(symbol) {
    this.#sendReference(symbol);
  }

  onUnsubscribe(symbol) {
    this.prices.delete(symbol);
  }

  close() {
    super.close();
    clearInterval(this.tickTimer);
  }

  flush() {
    super.flush();
    this.emit(
      "portfolio",
      DEMO_POSITIONS.map((p) => ({
        key: `DEMO|${p.symbol}`,
        account: "DEMO",
        symbol: p.symbol.replace(/^.*:/, ""),
        secType: "STK",
        currency: currencyOf(p.symbol),
        quantity: p.quantity,
        avgCost: p.avgCost,
        multiplier: 1,
        price: this.#price(p.symbol),
        delayed: false,
      }))
    );
  }

  #prevClose(symbol) {
    if (!this.prevCloses.has(symbol)) {
      const seed = SEED_PRICES[symbol] ?? 20 + Math.random() * 180;
      this.prevCloses.set(symbol, seed * (1 + (Math.random() - 0.5) * 0.03));
    }
    return this.prevCloses.get(symbol);
  }

  #sendReference(symbol) {
    this.reference(symbol, this.#prevClose(symbol));
  }

  #price(symbol) {
    if (!this.prices.has(symbol)) this.prices.set(symbol, SEED_PRICES[symbol] ?? this.#prevClose(symbol));
    return this.prices.get(symbol);
  }

  #tick() {
    const tracked = new Set([...this.symbols, ...DEMO_POSITIONS.map((p) => p.symbol)]);
    for (const symbol of tracked) {
      // Small random walk, about ±0.4% per tick.
      const price = Math.max(0.01, this.#price(symbol) * (1 + (Math.random() - 0.5) * 0.008));
      this.prices.set(symbol, price);
      this.push({ symbol, price, time: Date.now(), currency: currencyOf(symbol) });
    }
  }
}
