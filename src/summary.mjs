/**
 * End-of-day summary: when to send it (after the last market you follow has
 * closed) and what it says. Free of Electron so it can be tested alone.
 */
import { zonedToUtc } from "./timezone.mjs";

// Regular closing time per market, in the exchange's time zone.
export const CLOSES = {
  US: ["America/New_York", 16, 0], SIX: ["Europe/Zurich", 17, 30], LSE: ["Europe/London", 16, 30],
  XETRA: ["Europe/Berlin", 17, 30], AMS: ["Europe/Amsterdam", 17, 30], PAR: ["Europe/Paris", 17, 30],
  MIL: ["Europe/Rome", 17, 30], TSE: ["Asia/Tokyo", 15, 30], HKEX: ["Asia/Hong_Kong", 16, 0],
  ASX: ["Australia/Sydney", 16, 0], TSX: ["America/Toronto", 16, 0],
};
const BY_CURRENCY = { USD: "US", CHF: "SIX", GBP: "LSE", EUR: "XETRA", JPY: "TSE", HKD: "HKEX", AUD: "ASX", CAD: "TSX" };

export const marketOfSymbol = (symbol) => (symbol.includes(":") ? symbol.split(":")[0] : "US");
export const marketOfCurrency = (currency) => BY_CURRENCY[currency] ?? null;

/** Local calendar day, "YYYY-MM-DD". */
export const localDay = (time) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function partsIn(zone, time) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" })
      .formatToParts(time)
      .map((x) => [x.type, x.value])
  );
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), weekday: p.weekday, day: `${p.year}-${p.month}-${p.day}` };
}

/**
 * When a market closes on the exchange's current day, or null if it doesn't
 * trade that day. IBKR's sessions win (holidays, early closes); otherwise
 * the regular close on weekdays.
 */
export function closeTime(key, now, hours = null) {
  const spec = CLOSES[key];
  if (!spec) return null;
  const [zone, h, mi] = spec;
  const today = partsIn(zone, now);
  if (hours?.sessions?.length && hours.sessions.at(-1).end > now - 86_400_000) {
    if (hours.closedDays?.includes(today.day)) return null;
    const ends = hours.sessions.map((s) => s.end).filter((end) => partsIn(zone, end).day === today.day);
    if (ends.length) return Math.max(...ends);
  }
  if (today.weekday === "Sat" || today.weekday === "Sun") return null;
  return zonedToUtc(today.y, today.m, today.d, h, mi, 0, zone);
}

// Regular opening time per market, in the exchange's time zone.
export const OPENS = {
  US: [9, 30], SIX: [9, 0], LSE: [8, 0], XETRA: [9, 0], AMS: [9, 0], PAR: [9, 0],
  MIL: [9, 0], TSE: [9, 0], HKEX: [9, 30], ASX: [10, 0], TSX: [9, 30],
};

/** When a market opens on the exchange's current day, or null on weekends. */
export function openTime(key, now) {
  const spec = CLOSES[key];
  const open = OPENS[key];
  if (!spec || !open) return null;
  const today = partsIn(spec[0], now);
  if (today.weekday === "Sat" || today.weekday === "Sun") return null;
  return zonedToUtc(today.y, today.m, today.d, open[0], open[1], 0, spec[0]);
}

/**
 * True once every followed market that trades today has closed (plus a few
 * minutes for closing prices), on a day the summary hasn't been sent yet.
 * @param {string[]} keys market keys to follow
 * @param {Record<string, object>} hoursByKey IBKR sessions per market, if known
 */
export function summaryDue(now, keys, hoursByKey, lastSentDay, graceMs = 5 * 60_000) {
  if (lastSentDay === localDay(now)) return false;
  const closes = [...new Set(keys)].map((k) => closeTime(k, now, hoursByKey[k])).filter((t) => t !== null);
  if (!closes.length) return false;
  // Only markets whose close falls on today's local date count; Tokyo closing
  // in the early morning shouldn't trigger before Zurich and New York.
  const todays = closes.filter((t) => localDay(t) === localDay(now));
  if (!todays.length) return false;
  return now >= Math.max(...todays) + graceMs;
}

const pct = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
const money = (v) => `${v >= 0 ? "+" : ""}${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * @param {{ stocks: {symbol, dayChange}[], accounts: {currency, netLiquidation, dailyPnL}[] }} data
 * @returns {{ title, body } | null} null when there's nothing to say
 */
export function buildSummary({ stocks = [], accounts = [] }) {
  const lines = [];
  let title = null;
  const account = accounts.find((a) => Number.isFinite(a.dailyPnL) && Number.isFinite(a.netLiquidation));
  if (account) {
    const start = account.netLiquidation - account.dailyPnL;
    const share = start ? (account.dailyPnL / start) * 100 : null;
    title = `Portfolio ${share !== null ? pct(share) : ""} today`.replace("  ", " ");
    lines.push(`${money(account.dailyPnL)} ${account.currency ?? ""}`.trim());
  }
  const moved = stocks.filter((s) => Number.isFinite(s.dayChange)).sort((a, b) => b.dayChange - a.dayChange);
  if (moved.length) {
    const best = moved[0];
    const worst = moved.at(-1);
    title ??= `Watchlist: ${best.symbol} ${pct(best.dayChange)} led today`;
    lines.push(moved.length > 1 ? `Best ${best.symbol} ${pct(best.dayChange)} · Worst ${worst.symbol} ${pct(worst.dayChange)}` : `${best.symbol} ${pct(best.dayChange)}`);
  }
  if (!title) return null;
  return { title, body: lines.join("\n") };
}

/** Notification text for a new fill. */
export function describeFill(trade) {
  const verb = trade.side === "sell" ? "Sold" : "Bought";
  const price = Number.isFinite(trade.price) ? ` at ${trade.price.toFixed(2)} ${trade.currency ?? ""}` : "";
  return { title: `${verb} ${trade.shares} ${trade.symbol}`, body: `Filled${price.trimEnd()}.` };
}
