/**
 * The checks every order proposal must pass, whoever proposed it (Claude
 * today, the user's own bots later). Pure functions, so they can be tested
 * alone; the limits come from the user's settings and nothing a proposal
 * says can change them.
 */

export const DEFAULT_LIMITS = {
  enabled: false, // the kill switch: off means no proposal can be made or sent
  maxOrderValue: 1000, // per order, in the account's base currency
  maxDayValue: 5000, // all orders sent today together, in the base currency
  maxPriceGap: 5, // a limit price may be at most this many percent from the last price
};

export const SIDES = ["buy", "sell"];
export const TIFS = ["DAY", "GTC"];
const PRICE_MAX_AGE_MS = 30 * 60_000; // delayed prices are 15 minutes late

/** IBKR paper trading accounts start with D (DU…, DF…); the demo is simulated. */
export function isPaperAccount(id) {
  return typeof id === "string" && (/^D[A-Z]?\d+$/.test(id) || id === "DEMO");
}

/** Cleans user-entered limits; anything invalid keeps the previous value. */
export function normalizeLimits(changes, current = DEFAULT_LIMITS) {
  const next = { ...DEFAULT_LIMITS, ...current };
  if (typeof changes?.enabled === "boolean") next.enabled = changes.enabled;
  for (const key of ["maxOrderValue", "maxDayValue", "maxPriceGap"]) {
    const v = Number(changes?.[key]);
    if (changes?.[key] !== undefined && Number.isFinite(v) && v > 0) next[key] = v;
  }
  next.maxPriceGap = Math.min(next.maxPriceGap, 20);
  return next;
}

/**
 * Shape of an order as a proposal source sends it.
 * @returns {{ order?: object, error?: string }}
 */
export function parseOrder(input) {
  const symbol = String(input?.symbol ?? "").trim().toUpperCase();
  const side = String(input?.side ?? "").toLowerCase();
  const quantity = Number(input?.quantity);
  const limitPrice = Number(input?.limitPrice);
  const tif = String(input?.tif ?? "DAY").toUpperCase();
  if (!/^([A-Z]{2,5}:)?[A-Z0-9.]{1,12}$/.test(symbol)) return { error: "Unknown symbol format." };
  if (!SIDES.includes(side)) return { error: "Side must be buy or sell." };
  if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 1_000_000) return { error: "Quantity must be a whole number of shares above zero." };
  if (!Number.isFinite(limitPrice) || limitPrice <= 0) return { error: "Limit price must be above zero." };
  if (!TIFS.includes(tif)) return { error: "Valid must be DAY or GTC." };
  const reason = String(input?.reason ?? "").trim().slice(0, 600);
  return { order: { symbol, side, quantity, limitPrice: Math.round(limitPrice * 10_000) / 10_000, tif, reason } };
}

/**
 * Runs every check. Returns the order's value and each check's result, so
 * the ticket can show why an order may or may not be sent.
 * @param {object} order from parseOrder
 * @param {{
 *   limits, account: { id, currency, rates }, price: { value, currency, updatedAt } | null,
 *   held: number, allowed: boolean, sentToday: number, now: number
 * }} ctx
 */
export function checkOrder(order, ctx) {
  const { limits, account, price, held, allowed, sentToday, now } = ctx;
  const checks = [];
  const add = (id, ok, text) => checks.push({ id, ok, text });

  add("enabled", limits.enabled, limits.enabled ? "Order proposals are on" : "Order proposals are turned off in Settings");
  add("paper", isPaperAccount(account?.id), account?.id ? `${account.id} is ${isPaperAccount(account.id) ? "a paper account" : "a live account; only paper trading is allowed"}` : "No IBKR account connected");
  add("listed", allowed, allowed ? `${order.symbol} is on your watchlist or in your portfolio` : `${order.symbol} isn't on your watchlist or in your portfolio`);
  if (order.side === "sell") {
    add("held", order.quantity <= held, order.quantity <= held ? `You hold ${held} shares` : `You hold ${held} shares; selling more would open a short position`);
  }

  const fresh = price && Number.isFinite(price.value) && now - (price.updatedAt ?? 0) <= PRICE_MAX_AGE_MS;
  let gap = null;
  if (fresh) {
    gap = ((order.limitPrice - price.value) / price.value) * 100;
    const ok = Math.abs(gap) <= limits.maxPriceGap;
    add("price", ok, `Limit is ${gap >= 0 ? "+" : ""}${gap.toFixed(2)}% from the last price ${price.value.toFixed(2)}${ok ? "" : ` (at most ±${limits.maxPriceGap}%)`}`);
  } else {
    add("price", false, "No recent price to compare the limit with");
  }

  const currency = price?.currency ?? null;
  const value = order.quantity * order.limitPrice;
  const base = account?.currency ?? null;
  const rate = currency && base ? (currency === base ? 1 : account.rates?.[currency]) : null;
  const valueBase = Number.isFinite(rate) && rate > 0 ? value * rate : null;
  if (valueBase === null) {
    add("value", false, `Can't convert ${currency ?? "the order's currency"} to ${base ?? "the account currency"}`);
  } else {
    const fmt = (v) => `${v.toLocaleString("en-US", { maximumFractionDigits: 0 })} ${base}`;
    add("value", valueBase <= limits.maxOrderValue, `Order value ${fmt(valueBase)}, limit ${fmt(limits.maxOrderValue)} per order`);
    add("day", sentToday + valueBase <= limits.maxDayValue, `Sent today ${fmt(sentToday)} + this order, limit ${fmt(limits.maxDayValue)} per day`);
  }

  return { ok: checks.every((c) => c.ok), checks, value, currency, valueBase, baseCurrency: base, priceGap: gap };
}
