/**
 * Price history: chart ranges, bar parsing and summary stats.
 * Free of Electron and IBKR so it can be tested alone.
 *
 * A bar is { t: ms since epoch, o, h, l, c }.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Chart ranges. `ibkr` is the TWS durationStr / barSizeSetting pair,
 * `finnhub` the candle resolution and how far back to ask, `span` and `bars`
 * how the demo spreads its made-up bars, `cacheMs` how long a history stays fresh.
 */
export const RANGES = {
  "1D": { label: "1D", ibkr: ["1 D", "5 mins"], finnhub: ["5", DAY], span: 6.5 * HOUR, bars: 78, cacheMs: MINUTE },
  "1W": { label: "1W", ibkr: ["1 W", "30 mins"], finnhub: ["30", 7 * DAY], span: 7 * DAY, bars: 65, cacheMs: 5 * MINUTE },
  "1M": { label: "1M", ibkr: ["1 M", "1 hour"], finnhub: ["60", 30 * DAY], span: 30 * DAY, bars: 150, cacheMs: 30 * MINUTE },
  "6M": { label: "6M", ibkr: ["6 M", "1 day"], finnhub: ["D", 182 * DAY], span: 182 * DAY, bars: 126, cacheMs: HOUR },
  "1Y": { label: "1Y", ibkr: ["1 Y", "1 day"], finnhub: ["D", 365 * DAY], span: 365 * DAY, bars: 252, cacheMs: HOUR },
  "5Y": { label: "5Y", ibkr: ["5 Y", "1 week"], finnhub: ["W", 5 * 365 * DAY], span: 5 * 365 * DAY, bars: 260, cacheMs: HOUR },
};

export const RANGE_IDS = Object.keys(RANGES);

/** Ranges whose bars are shorter than a day, so the chart labels times. */
export const isIntraday = (range) => range === "1D" || range === "1W" || range === "1M";

/**
 * Parses the time of an IBKR bar. With formatDate 2, intraday bars come as
 * epoch seconds; daily and weekly bars as "yyyyMMdd".
 * @returns {number|null} ms since epoch
 */
export function parseIbkrTime(value) {
  const text = String(value).trim();
  if (/^\d{9,10}$/.test(text)) return Number(text) * 1000;
  const day = /^(\d{4})(\d{2})(\d{2})/.exec(text);
  if (day) return Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 12);
  return null;
}

/** Keeps valid bars, oldest first, one per timestamp. */
export function cleanBars(bars) {
  const byTime = new Map();
  for (const b of bars) {
    if (!Number.isFinite(b.t) || !(b.c > 0)) continue;
    byTime.set(b.t, { t: b.t, o: b.o > 0 ? b.o : b.c, h: b.h > 0 ? b.h : b.c, l: b.l > 0 ? b.l : b.c, c: b.c });
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/** First, last, high, low and change over the bars, or null without bars. */
export function summarize(bars) {
  if (!bars.length) return null;
  const first = bars[0].o;
  const last = bars.at(-1).c;
  let high = -Infinity;
  let low = Infinity;
  for (const b of bars) {
    high = Math.max(high, b.h);
    low = Math.min(low, b.l);
  }
  return { first, last, high, low, change: last - first, changePct: ((last - first) / first) * 100 };
}

/** Small seeded random generator, so the demo shows the same chart each time. */
function seeded(seedText) {
  let seed = [...seedText].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 2654435761), 1779033703) >>> 0;
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Made-up history ending at `lastPrice`, for demo mode.
 * Walks backwards from the last price so the chart joins the live one.
 */
export function demoBars(symbol, range, lastPrice, now = Date.now()) {
  const { span, bars: count } = RANGES[range];
  const step = span / count;
  const random = seeded(`${symbol}|${range}`);
  const volatility = Math.min(0.05, 0.0025 * Math.sqrt(step / (5 * MINUTE)));
  const drift = (random() - 0.45) * volatility * 0.3;
  const bars = [];
  let close = lastPrice;
  for (let i = 0; i < count; i++) {
    const open = close / (1 + drift + (random() - 0.5) * volatility * 2);
    const high = Math.max(open, close) * (1 + random() * volatility * 0.6);
    const low = Math.min(open, close) * (1 - random() * volatility * 0.6);
    bars.push({ t: now - i * step, o: open, h: high, l: low, c: close });
    close = open;
  }
  return bars.reverse();
}
