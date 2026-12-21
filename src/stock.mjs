const HISTORY_LENGTH = 60;

/**
 * One symbol on the watchlist and what the app has seen of its price.
 */
export default class Stock {
  /**
   * @param {string} symbol
   * @param {{ price?: number|null, updatedAt?: number|null, currency?: string|null }} saved
   */
  constructor(symbol, { price = null, updatedAt = null, currency = null } = {}) {
    this.symbol = symbol;
    this.price = price;
    this.updatedAt = updatedAt;
    this.currency = currency;
    this.delayed = false;
    this.isClose = false; // price is the previous close, not a trade
    this.error = null;
    this.sessionStart = null; // first price seen since the app started
    this.history = [];
  }

  /**
   * Records a new price from a feed.
   * @param {{ price: number, time?: number, currency?: string, delayed?: boolean, isClose?: boolean }} trade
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
  }

  setError(message) {
    this.error = message;
  }

  /** Percent change since the first price this session, or null. */
  get sessionChange() {
    if (this.sessionStart === null || this.price === null) return null;
    return ((this.price - this.sessionStart) / this.sessionStart) * 100;
  }

  /** What is saved to disk. */
  toStored() {
    return { symbol: this.symbol, price: this.price, updatedAt: this.updatedAt, currency: this.currency };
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
      sessionChange: this.sessionChange,
      history: [...this.history],
    };
  }
}
