/**
 * Intraday bars and the indicators a day trader looks at. Pure functions,
 * so a brain sees the same numbers in tests, live, and in a backtest.
 * A bar is { time, open, high, low, close, volume } with time in ms.
 */

/** Builds N-minute bars from price ticks; seed it with history first. */
export class BarBuilder {
  constructor(minutes = 5, keep = 200) {
    this.ms = minutes * 60_000;
    this.keep = keep;
    this.bars = [];
  }

  seed(bars) {
    this.bars = bars.filter((b) => Number.isFinite(b.close)).slice(-this.keep).map((b) => ({ ...b, volume: b.volume ?? 0 }));
  }

  /** A trade or quote at `time`; volume is the size since the last tick, if known. */
  tick(time, price, volume = 0) {
    if (!(price > 0)) return;
    const start = Math.floor(time / this.ms) * this.ms;
    const last = this.bars.at(-1);
    if (last && last.time === start) {
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
      last.volume += volume;
    } else if (!last || start > last.time) {
      this.bars.push({ time: start, open: price, high: price, low: price, close: price, volume });
      if (this.bars.length > this.keep) this.bars.shift();
    }
  }
}

export function ema(values, n) {
  if (values.length < n) return null;
  const k = 2 / (n + 1);
  let e = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (const v of values.slice(n)) e = v * k + e * (1 - k);
  return e;
}

/** Wilder's RSI. */
export function rsi(values, n = 14) {
  if (values.length <= n) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Average true range. */
export function atr(bars, n = 14) {
  if (bars.length <= n) return null;
  const tr = bars.slice(1).map((b, i) => Math.max(b.high - b.low, Math.abs(b.high - bars[i].close), Math.abs(b.low - bars[i].close)));
  return tr.slice(-n).reduce((a, b) => a + b, 0) / n;
}

/** Volume-weighted average price; the mean typical price when volume is unknown. */
export function vwap(bars) {
  if (!bars.length) return null;
  const vol = bars.reduce((s, b) => s + (b.volume || 0), 0);
  const tp = (b) => (b.high + b.low + b.close) / 3;
  if (vol > 0) return bars.reduce((s, b) => s + tp(b) * (b.volume || 0), 0) / vol;
  return bars.reduce((s, b) => s + tp(b), 0) / bars.length;
}

const r = (v, d = 2) => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

/**
 * What a brain sees about one stock's day.
 * @param {object[]} bars intraday bars, oldest first
 * @param {number} dayStart only bars from here count toward VWAP, high and low
 */
export function indicators(bars, dayStart = 0) {
  const today = bars.filter((b) => b.time >= dayStart);
  const closes = bars.map((b) => b.close);
  const last = closes.at(-1) ?? null;
  const day = today.length ? today : bars.slice(-1);
  const open = day[0]?.open ?? null;
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  return {
    last: r(last, 4),
    dayOpen: r(open, 4),
    dayHigh: r(Math.max(...day.map((b) => b.high)), 4),
    dayLow: r(Math.min(...day.map((b) => b.low)), 4),
    changeFromOpenPct: open ? r(((last - open) / open) * 100) : null,
    vwap: r(vwap(day), 4),
    aboveVwap: last !== null && vwap(day) !== null ? last > vwap(day) : null,
    ema9: r(e9, 4),
    ema21: r(e21, 4),
    trend: e9 === null || e21 === null ? "unknown" : e9 > e21 * 1.0005 ? "up" : e9 < e21 * 0.9995 ? "down" : "flat",
    rsi14: r(rsi(closes, 14), 1),
    atr14: r(atr(bars, 14), 4),
    bars: bars.length,
  };
}
