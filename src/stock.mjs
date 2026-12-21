const HISTORY_LENGTH = 60;

/**
 * One symbol on the watchlist and what the app has seen of its price.
 */
export default class Stock {
  /**
   * @param {string} symbol
   * @param {{ price?: number|null, updatedAt?: number|null, currency?: string|null, alert?: object|null }} saved
   */
  constructor(symbol, { price = null, updatedAt = null, currency = null, alert = null } = {}) {
    this.symbol = symbol;
    this.price = price;
    this.updatedAt = updatedAt;
    this.currency = currency;
    this.prevClose = null;
    this.delayed = false;
    this.isClose = false; // price is a closing price, not a live trade
    this.error = null;
    this.sessionStart = null; // first price seen since the app started
    this.history = [];
    this.alert = normalizeAlert(alert);
    this.fired = { above: false, below: false };
    this.details = null; // bid/ask, day and 52-week range, dividends
  }

  /**
   * Records a new price from a feed.
   * @param {{ price: number, time?: number, currency?: string, delayed?: boolean, isClose?: boolean }} trade
   * @returns {{ kind: "above"|"below", threshold: number }[]} alerts that fired
   */
  update({ price, time = Date.now(), currency, delayed = false, isClose = false }) {
    if (this.sessionStart === null || (this.isClose && !isClose)) this.sessionStart = price;
    this.price = price;
    this.updatedAt = time;
    if (currency) this.currency = currency;
    this.delayed = delayed;
    this.isClose = isClose;
    this.error = null;
    this.history.push(price);
    if (this.history.length > HISTORY_LENGTH) this.history.shift();
    // Closing prices can be hours old; only live prices trigger alerts.
    return isClose ? [] : this.#checkAlerts();
  }

  setPrevClose(value) {
    if (Number.isFinite(value) && value > 0) this.prevClose = value;
  }

  setError(message) {
    this.error = message;
  }

  /**
   * Sets or clears the price alert. An alert fires once each time the price
   * crosses its threshold, and again only after the price has gone back.
   * @param {{ above?: number|null, below?: number|null } | null} alert
   */
  setAlert(alert) {
    this.alert = normalizeAlert(alert);
    this.fired = { above: false, below: false };
  }

  /** Percent change against the previous close, or null if unknown. */
  get dayChange() {
    if (this.prevClose === null || this.price === null) return null;
    return ((this.price - this.prevClose) / this.prevClose) * 100;
  }

  /** Percent change since the first price this session, or null. */
  get sessionChange() {
    if (this.sessionStart === null || this.price === null) return null;
    return ((this.price - this.sessionStart) / this.sessionStart) * 100;
  }

  #checkAlerts() {
    if (!this.alert) return [];
    const fired = [];
    for (const kind of ["above", "below"]) {
      const threshold = this.alert[kind];
      if (threshold === null) continue;
      const hit = kind === "above" ? this.price >= threshold : this.price <= threshold;
      if (hit && !this.fired[kind]) fired.push({ kind, threshold });
      this.fired[kind] = hit;
    }
    return fired;
  }

  /** What is saved to disk. */
  toStored() {
    return {
      symbol: this.symbol,
      price: this.price,
      updatedAt: this.updatedAt,
      currency: this.currency,
      alert: this.alert,
    };
  }

  /** What is sent to the window. */
  toView() {
    return {
      symbol: this.symbol,
      price: this.price,
      currency: this.currency,
      updatedAt: this.updatedAt,
      delayed: this.delayed,
      isClose: this.isClose,
      error: this.error,
      prevClose: this.prevClose,
      dayChange: this.dayChange,
      sessionChange: this.sessionChange,
      history: [...this.history],
      alert: this.alert,
      details: this.details,
    };
  }
}

function normalizeAlert(alert) {
  if (!alert) return null;
  const clean = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
  const above = clean(alert.above);
  const below = clean(alert.below);
  const valid = (v) => v === null || (Number.isFinite(v) && v > 0);
  if (!valid(above) || !valid(below) || (above === null && below === null)) return null;
  return { above, below };
}
