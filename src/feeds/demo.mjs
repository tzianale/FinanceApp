import PriceFeed from "./feed.mjs";
import { demoBars } from "../history.mjs";
import { IBKR_MARKETS, marketName } from "../symbol.mjs";
import { parseTradingHours } from "../sessions.mjs";
import { blackScholes, futureExpirations, strikesNear, timeToExpiry, chainSummary } from "../options.mjs";

// Typical implied volatility per demo stock.
const DEMO_IV = { AAPL: 0.24, MSFT: 0.22, NVDA: 0.48, TSLA: 0.55, AMZN: 0.3, GOOGL: 0.27, META: 0.33, "SIX:NESN": 0.17, "SIX:ROG": 0.2, "SIX:UBSG": 0.28 };

// Regular sessions for the demo's markets, sent the way IBKR sends liquid hours.
const DEMO_HOURS = { "": ["America/New_York", "0930", "1600"], SIX: ["Europe/Zurich", "0900", "1730"] };

function demoHours(symbol) {
  const market = symbol.includes(":") ? symbol.split(":")[0] : "";
  const spec = DEMO_HOURS[market];
  if (!spec) return null;
  const [zone, open, close] = spec;
  const days = [];
  for (let i = -1; i < 8; i++) {
    const d = new Date(Date.now() + i * 86_400_000);
    const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d).replaceAll("-", "");
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short" }).format(d);
    if (weekday === "Sat" || weekday === "Sun") continue;
    if (!days.some((x) => x.startsWith(ymd))) days.push(`${ymd}:${open}-${ymd}:${close}`);
  }
  return parseTradingHours(days.join(";"), zone);
}

// Rough starting points so the demo looks plausible. Not real quotes.
const SEED_PRICES = {
  AAPL: 230, MSFT: 420, NVDA: 130, TSLA: 250, AMZN: 190, GOOGL: 170, META: 560,
  "SIX:NESN": 80, "SIX:ROG": 260, "SIX:UBSG": 27,
  AMD: 145, NFLX: 880, JPM: 245, KO: 63, "SIX:NOVN": 92, "SIX:ZURN": 545, "SIX:ABBN": 48, "SIX:LOGN": 74,
  "LSE:VOD": 0.7, "LSE:HSBA": 8.9, "LSE:SHEL": 26, "XETRA:SAP": 255, "XETRA:SIE": 190, "XETRA:BMW": 78,
  "AMS:ASML": 680, "TSE:7203": 2750, "TSE:6758": 3400,
};
// Names the demo search knows, as IBKR would return them.
const DEMO_COMPANIES = {
  AAPL: "Apple Inc", MSFT: "Microsoft Corp", NVDA: "NVIDIA Corp", TSLA: "Tesla Inc",
  AMZN: "Amazon.com Inc", GOOGL: "Alphabet Inc-Cl A", META: "Meta Platforms Inc-Class A",
  "SIX:NESN": "Nestle SA-Reg", "SIX:ROG": "Roche Holding AG-Genusschein", "SIX:UBSG": "UBS Group AG-Reg",
  "SIX:NOVN": "Novartis AG-Reg", "LSE:VOD": "Vodafone Group PLC", "XETRA:SAP": "SAP SE",
  "AMS:ASML": "ASML Holding NV", "TSE:7203": "Toyota Motor Corp",
  AMD: "Advanced Micro Devices", NFLX: "Netflix Inc", JPM: "JPMorgan Chase & Co", KO: "Coca-Cola Co",
  "SIX:ZURN": "Zurich Insurance Group AG", "SIX:ABBN": "ABB Ltd-Reg", "SIX:LOGN": "Logitech International-Reg",
  "LSE:HSBA": "HSBC Holdings PLC", "LSE:SHEL": "Shell PLC", "XETRA:SIE": "Siemens AG-Reg", "XETRA:BMW": "Bayerische Motoren Werke AG",
  "TSE:6758": "Sony Group Corp",
};

const DEMO_INDUSTRIES = {
  AAPL: "Technology", MSFT: "Technology", NVDA: "Technology", TSLA: "Consumer, Cyclical",
  "SIX:NESN": "Consumer, Non-cyclical", "SIX:ROG": "Consumer, Non-cyclical", "SIX:UBSG": "Financial",
};

// A made-up account for the Portfolio page.
const DEMO_POSITIONS = [
  { symbol: "AAPL", quantity: 25, avgCost: 182.4 },
  { symbol: "NVDA", quantity: 40, avgCost: 96.1 },
  { symbol: "MSFT", quantity: 10, avgCost: 431.0 },
  { symbol: "SIX:NESN", quantity: 60, avgCost: 88.5 },
  { symbol: "SIX:UBSG", quantity: 150, avgCost: 21.8 },
];

// Made-up recent trades and resting orders, relative to now.
const HOUR = 3_600_000;
const DEMO_TRADES = [
  { symbol: "NVDA", side: "buy", shares: 10, price: 127.85, hoursAgo: 1.5, commission: 1.0, realizedPnL: null },
  { symbol: "SIX:UBSG", side: "sell", shares: 50, price: 26.9, hoursAgo: 4, commission: 5.0, realizedPnL: 252.5 },
  { symbol: "AAPL", side: "buy", shares: 5, price: 226.1, hoursAgo: 27, commission: 1.0, realizedPnL: null },
];
const DEMO_ORDERS = [
  { symbol: "AAPL", side: "buy", quantity: 5, type: "LMT", limit: 215, stop: null, tif: "GTC", status: "Submitted" },
  { symbol: "NVDA", side: "sell", quantity: 20, type: "STP", limit: null, stop: 112, tif: "GTC", status: "Submitted" },
  { symbol: "SIX:NESN", side: "sell", quantity: 30, type: "LMT", limit: 92, stop: null, tif: "DAY", status: "PreSubmitted" },
];
const CHF_IN_USD = 1.12;

const currencyOf = (symbol) => IBKR_MARKETS[symbol.includes(":") ? symbol.split(":")[0] : ""]?.currency ?? "USD";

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

  get supportsActivity() {
    return true;
  }

  get supportsAccount() {
    return true;
  }

  async searchSymbols(query) {
    const q = query.trim().toLowerCase();
    return Object.entries(DEMO_COMPANIES)
      .filter(([symbol, name]) => symbol.toLowerCase().replace(/^.*:/, "").startsWith(q) || name.toLowerCase().includes(q))
      .map(([symbol, name]) => ({
        symbol,
        ticker: symbol.replace(/^.*:/, ""),
        name,
        market: marketName(symbol),
        currency: currencyOf(symbol),
      }));
  }

  get supportsScanner() {
    return true;
  }

  /** A made-up scan from the demo's companies, with simulated changes. */
  async scan(kind, market) {
    await new Promise((resolve) => setTimeout(resolve, 600)); // feel like a real request
    const inMarket = Object.keys(DEMO_COMPANIES).filter((s) => (market === "US" ? !s.includes(":") : s.startsWith(`${market}:`)));
    const rows = inMarket.map((symbol) => {
      // Stocks the demo doesn't tick yet get a day's move of up to ±4%.
      if (!this.prices.has(symbol)) this.prices.set(symbol, this.#prevClose(symbol) * (1 + (Math.random() - 0.5) * 0.08));
      const price = this.#price(symbol);
      const close = this.#prevClose(symbol);
      return {
        symbol, name: DEMO_COMPANIES[symbol], currency: currencyOf(symbol), price,
        change: ((price - close) / close) * 100, delayed: false, volume: Math.random(),
      };
    });
    if (kind === "gainers") rows.sort((a, b) => b.change - a.change);
    else if (kind === "losers") rows.sort((a, b) => a.change - b.change);
    else rows.sort((a, b) => b.volume - a.volume);
    return rows.map(({ volume, ...r }, i) => ({ ...r, rank: i + 1 }));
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
    this.#emitDetails();
    this.#emitAccount();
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
        dailyPnL: (this.#price(p.symbol) - this.#prevClose(p.symbol)) * p.quantity,
        industry: DEMO_INDUSTRIES[p.symbol] ?? null,
        name: DEMO_COMPANIES[p.symbol] ?? null,
        pnlValue: this.#price(p.symbol) * p.quantity,
      }))
    );
    this.#emitActivity();
  }

  /** A made-up option chain priced with Black-Scholes, with a volatility smile. */
  async getOptionChain(symbol, expiry = null) {
    const price = this.prices.get(symbol) ?? SEED_PRICES[symbol];
    if (!price) throw new Error("No options found for this symbol in the demo. Try AAPL, NVDA or SIX:NESN.");
    const now = Date.now();
    // Weekly Fridays for six weeks, then the third Friday of the next six months.
    // Christmas and New Year's Day expiries move to the Thursday before, as on the exchanges.
    const day = (d) => {
      const x = new Date(d);
      if ((x.getUTCMonth() === 11 && x.getUTCDate() === 25) || (x.getUTCMonth() === 0 && x.getUTCDate() === 1)) x.setUTCDate(x.getUTCDate() - 1);
      return `${x.getUTCFullYear()}${String(x.getUTCMonth() + 1).padStart(2, "0")}${String(x.getUTCDate()).padStart(2, "0")}`;
    };
    const fridays = [];
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7 || 7));
    for (let i = 0; i < 6; i++, d.setUTCDate(d.getUTCDate() + 7)) fridays.push(day(d));
    for (let m = 1; m <= 6; m++) {
      const first = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + m, 1));
      first.setUTCDate(1 + ((5 - first.getUTCDay() + 7) % 7) + 14);
      fridays.push(day(first));
    }
    const expirations = futureExpirations(fridays, now);
    const chosen = expirations.includes(expiry) ? expiry : expirations[0];
    const step = price < 25 ? 0.5 : price < 100 ? 1 : price < 250 ? 2.5 : 5;
    const all = [];
    for (let k = Math.floor((price * 0.6) / step) * step; k <= price * 1.4; k += step) all.push(Math.round(k * 100) / 100);
    const strikes = strikesNear(all, price, 20, 0.2);
    const { years, days } = timeToExpiry(chosen, now);
    const baseIv = DEMO_IV[symbol] ?? 0.3;
    let seed = [...`${symbol}${chosen}`].reduce((s, ch) => (s * 31 + ch.charCodeAt(0)) % 2147483647, 7);
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const contracts = [];
    for (const strike of strikes) {
      const m = Math.log(strike / price);
      const iv = baseIv * (1 + 1.6 * m * m - 0.35 * m) * (1 + 0.15 / Math.sqrt(Math.max(days, 1)));
      for (const right of ["C", "P"]) {
        const g = blackScholes({ S: price, K: strike, T: years, sigma: iv, right });
        const fair = Math.max(g.price, 0.01);
        const half = Math.max(0.01, fair * 0.02 + 0.02);
        const activity = Math.exp(-Math.abs(m) * 14) * (right === "C" ? 1 : 0.75) * (days < 10 ? 1.6 : 1);
        const volume = Math.round(activity * (400 + rand() * 4000));
        contracts.push({
          strike, right,
          bid: Math.max(0.01, Math.round((fair - half) * 100) / 100), ask: Math.round((fair + half) * 100) / 100,
          last: Math.round(fair * (1 + (rand() - 0.5) * 0.04) * 100) / 100, model: fair,
          volume, openInterest: Math.round(volume * (2 + rand() * 9) + rand() * 300),
          iv, delta: g.delta, gamma: g.gamma, vega: g.vega, theta: g.theta,
        });
      }
    }
    const sum = chainSummary(contracts);
    await new Promise((resolve) => setTimeout(resolve, 400));
    return {
      symbol, currency: currencyOf(symbol), price, multiplier: 100, expirations, expiry: chosen, delayed: false, contracts,
      totals: { callVolume: Math.round(sum.callVolume * 3.2), putVolume: Math.round(sum.putVolume * 3.2), callOpenInterest: Math.round(sum.callOpenInterest * 4), putOpenInterest: Math.round(sum.putOpenInterest * 4) },
      impliedVolatility: baseIv, historicalVolatility: baseIv * 0.86, at: now,
    };
  }

  get supportsOptions() {
    return true;
  }

  get supportsOrders() {
    return true;
  }

  /**
   * Simulated paper trading: the order works at once and fills two seconds
   * later if its limit reaches the price, at the price.
   */
  async submitOrder({ kind = "stock", symbol, side, quantity, limitPrice, tif }) {
    const orderId = (this.nextOrderId = (this.nextOrderId ?? 100) + 1);
    this.demoOrders ??= new Map();
    if (kind === "option") {
      // Simulated option orders fill at their limit two seconds later.
      setTimeout(() => this.emit("order-status", { orderId, status: "Submitted", filled: 0, avgPrice: 0 }), 300);
      setTimeout(() => this.emit("order-status", { orderId, status: "Filled", filled: quantity, avgPrice: limitPrice }), 2000);
      return orderId;
    }
    this.demoOrders.set(orderId, { symbol, side, quantity, limitPrice, tif, status: "Submitted", at: Date.now() });
    setTimeout(() => this.emit("order-status", { orderId, status: "Submitted", filled: 0, avgPrice: 0 }), 300);
    // Like an exchange, a working order fills once the price reaches its limit; checked on every tick.
    setTimeout(() => this.#matchOrders(), 2000);
    return orderId;
  }

  #matchOrders() {
    for (const [orderId, order] of this.demoOrders ?? []) {
      if (order.status !== "Submitted" || Date.now() - order.at < 2000) continue;
      const price = this.#price(order.symbol);
      if (order.side === "buy" ? order.limitPrice < price : order.limitPrice > price) continue;
      order.status = "Filled";
      this.demoFilled ??= [];
      this.demoFilled.unshift({ symbol: order.symbol, side: order.side, shares: order.quantity, price, at: Date.now(), commission: 1.0, realizedPnL: null });
      this.emit("order-status", { orderId, status: "Filled", filled: order.quantity, avgPrice: price });
      this.#emitActivity();
    }
  }

  async cancelOrder(orderId) {
    const order = this.demoOrders?.get(orderId);
    if (!order || order.status !== "Submitted") throw new Error("That order isn't working.");
    order.status = "Cancelled";
    setTimeout(() => this.emit("order-status", { orderId, status: "Cancelled", filled: 0, avgPrice: 0 }), 300);
  }

  #emitActivity() {
    if (!this.activityStart) this.activityStart = Date.now();
    // One made-up fill 45 seconds in, so the fill notification can be seen.
    if (!this.demoFill && Date.now() - this.activityStart > 45_000) {
      this.demoFill = { symbol: "SIX:NESN", side: "buy", shares: 15, price: this.#price("SIX:NESN"), hoursAgo: 0, commission: 5.0, realizedPnL: null };
      this.demoFillTime = Date.now();
    }
    const local = (symbol) => symbol.replace(/^.*:/, "");
    this.emit("activity", {
      trades: [...(this.demoFilled ?? []), ...(this.demoFill ? [{ ...this.demoFill, at: this.demoFillTime }] : []), ...DEMO_TRADES].map((t, i) => ({
        key: `demo-trade-${t.symbol}-${t.at ?? t.hoursAgo}`, account: "DEMO", symbol: local(t.symbol), secType: "STK", currency: currencyOf(t.symbol),
        side: t.side, shares: t.shares, price: t.price, time: t.at ?? this.activityStart - t.hoursAgo * HOUR, fills: 1,
        commission: t.commission, commissionCurrency: currencyOf(t.symbol), realizedPnL: t.realizedPnL,
      })),
      orders: [
        ...[...(this.demoOrders ?? [])].filter(([, o]) => o.status === "Submitted").map(([orderId, o]) => ({
          key: `demo-sent-${orderId}`, account: "DEMO", symbol: local(o.symbol), secType: "STK", currency: currencyOf(o.symbol),
          side: o.side, quantity: o.quantity, filled: 0, type: "LMT", limit: o.limitPrice, stop: null, tif: o.tif, status: "Submitted",
        })),
        ...DEMO_ORDERS.map((o, i) => ({
        key: `demo-order-${i}`, account: "DEMO", symbol: local(o.symbol), secType: "STK", currency: currencyOf(o.symbol),
        side: o.side, quantity: o.quantity, filled: 0, type: o.type, limit: o.limit, stop: o.stop, tif: o.tif, status: o.status,
        })),
      ],
    });
  }

  #emitDetails() {
    const details = {};
    for (const symbol of this.symbols) {
      const price = this.#price(symbol);
      const prev = this.#prevClose(symbol);
      details[symbol] = {
        bid: price * 0.9997,
        ask: price * 1.0003,
        dayOpen: prev * 1.002,
        dayHigh: Math.max(price, prev) * 1.006,
        dayLow: Math.min(price, prev) * 0.994,
        high52: (SEED_PRICES[symbol] ?? price) * 1.32,
        low52: (SEED_PRICES[symbol] ?? price) * 0.74,
        hours: demoHours(symbol),
        company: DEMO_COMPANIES[symbol] ? { name: DEMO_COMPANIES[symbol], industry: DEMO_INDUSTRIES[symbol] ?? null, category: null } : null,
        dividends: symbol === "AAPL"
          ? { past12: 1.0, next12: 1.04, nextDate: Date.UTC(2027, 1, 12, 12), nextAmount: 0.26 }
          : null,
      };
    }
    this.emit("details", details);
  }

  #emitAccount() {
    // The account's base currency is USD; convert the Swiss positions at a fixed demo rate.
    const usd = (symbol, amount) => amount * (currencyOf(symbol) === "CHF" ? CHF_IN_USD : 1);
    const value = DEMO_POSITIONS.reduce((sum, p) => sum + usd(p.symbol, this.#price(p.symbol) * p.quantity), 0);
    const daily = DEMO_POSITIONS.reduce(
      (sum, p) => sum + usd(p.symbol, (this.#price(p.symbol) - this.#prevClose(p.symbol)) * p.quantity),
      0
    );
    this.emit("account", [{
      id: "DEMO", currency: "USD",
      netLiquidation: value + 8420.15, cash: 8420.15,
      cashByCurrency: { USD: 5210.15, CHF: 3210 / CHF_IN_USD }, rates: { CHF: CHF_IN_USD }, buyingPower: 33680.6, availableFunds: 8420.15,
      grossPositionValue: value, excessLiquidity: 8420.15,
      dailyPnL: daily, unrealizedPnL: null, realizedPnL: 0,
    }]);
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
    this.#matchOrders();
  }
}
