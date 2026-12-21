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

// ---- Options -------------------------------------------------------------

/**
 * Option strategies a proposal may use. Each has a known maximum loss;
 * selling options without cover (shares or cash) isn't among them.
 * legs: [action, right] in order; spreads have a long and a short leg.
 */
export const OPTION_STRATEGIES = {
  long_call: { label: "Buy call", legs: [["buy", "C"]] },
  long_put: { label: "Buy put", legs: [["buy", "P"]] },
  bull_call_spread: { label: "Bull call spread", legs: [["buy", "C"], ["sell", "C"]] },
  bear_put_spread: { label: "Bear put spread", legs: [["buy", "P"], ["sell", "P"]] },
  cash_secured_put: { label: "Cash-secured put", legs: [["sell", "P"]] },
  covered_call: { label: "Covered call", legs: [["sell", "C"]] },
};

/** Shape of an option order as a source sends it. */
export function parseOptionOrder(input) {
  const symbol = String(input?.symbol ?? "").trim().toUpperCase();
  const strategy = String(input?.strategy ?? "");
  const spec = OPTION_STRATEGIES[strategy];
  const quantity = Number(input?.quantity);
  const limitPrice = Number(input?.limitPrice);
  const tif = String(input?.tif ?? "DAY").toUpperCase();
  if (!/^([A-Z]{2,5}:)?[A-Z0-9.]{1,12}$/.test(symbol)) return { error: "Unknown symbol format." };
  if (!spec) return { error: "Unknown or unsupported option strategy." };
  if (!Array.isArray(input?.legs) || input.legs.length !== spec.legs.length) return { error: `${spec.label} needs ${spec.legs.length} leg(s).` };
  const legs = input.legs.map((l) => ({ action: String(l?.action), right: String(l?.right), strike: Number(l?.strike), expiry: String(l?.expiry) }));
  for (const [i, [action, right]] of spec.legs.entries()) {
    const l = legs[i];
    if (l.action !== action || l.right !== right) return { error: `${spec.label}: leg ${i + 1} must ${action} a ${right === "C" ? "call" : "put"}.` };
    if (!(l.strike > 0) || !/^\d{8}$/.test(l.expiry)) return { error: "Each leg needs a strike and an expiry (YYYYMMDD)." };
  }
  if (legs.length === 2) {
    if (legs[0].expiry !== legs[1].expiry) return { error: "Both legs must expire on the same day." };
    const ok = strategy === "bull_call_spread" ? legs[1].strike > legs[0].strike : legs[1].strike < legs[0].strike;
    if (!ok) return { error: `${spec.label}: the strikes are the wrong way round.` };
  }
  if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 100) return { error: "Quantity must be 1 to 100 contracts." };
  if (!Number.isFinite(limitPrice) || limitPrice <= 0) return { error: "Limit price must be above zero." };
  if (!TIFS.includes(tif)) return { error: "Valid must be DAY or GTC." };
  // A debit spread can never cost more than its width.
  if (legs.length === 2 && limitPrice >= Math.abs(legs[1].strike - legs[0].strike)) return { error: "The spread's price must be below its width." };
  const reason = String(input?.reason ?? "").trim().slice(0, 600);
  const side = spec.legs.length === 2 ? "buy" : spec.legs[0][0];
  return { order: { kind: "option", symbol, strategy, legs, side, quantity, limitPrice: Math.round(limitPrice * 100) / 100, tif, reason } };
}

/** The most the order can lose, and the money that changes hands, in the option's currency. */
export function optionRisk(order, multiplier = 100) {
  const per = order.limitPrice * multiplier;
  const q = order.quantity;
  switch (order.strategy) {
    case "cash_secured_put":
      return { maxLoss: (order.legs[0].strike * multiplier - per) * q, premium: per * q, cash: order.legs[0].strike * multiplier * q };
    case "covered_call":
      return { maxLoss: 0, premium: per * q, cash: 0 };
    default:
      return { maxLoss: per * q, premium: per * q, cash: 0 };
  }
}

/**
 * Checks for an option order.
 * @param {{ limits, account, quotes: ({ bid, ask }|null)[], quotesAt, currency, multiplier, held, allowed, sentToday, now }} ctx
 *   quotes: one per leg, from a fresh option chain
 */
export function checkOptionOrder(order, ctx) {
  const { limits, account, quotes, quotesAt, held, allowed, sentToday, now } = ctx;
  const m = ctx.multiplier || 100;
  const checks = [];
  const add = (id, ok, text) => checks.push({ id, ok, text });

  add("enabled", limits.enabled, limits.enabled ? "Order proposals are on" : "Order proposals are turned off in Settings");
  add("paper", isPaperAccount(account?.id), account?.id ? `${account.id} is ${isPaperAccount(account.id) ? "a paper account" : "a live account; only paper trading is allowed"}` : "No IBKR account connected");
  add("listed", allowed, allowed ? `${order.symbol} is on your watchlist or in your portfolio` : `${order.symbol} isn't on your watchlist or in your portfolio`);
  if (order.strategy === "covered_call") {
    const need = order.quantity * m;
    add("held", held >= need, held >= need ? `You hold ${held} shares to cover ${order.quantity} call(s)` : `Covering ${order.quantity} call(s) needs ${need} shares; you hold ${held}`);
  }

  // The limit must sit near the market: within 20% of the net midpoint, or 5 cents.
  const fresh = Array.isArray(quotes) && quotes.length === order.legs.length && quotes.every((q) => q && q.bid > 0 && q.ask > 0) && now - (quotesAt ?? 0) <= 10 * 60_000;
  if (fresh) {
    const mids = quotes.map((q) => (q.bid + q.ask) / 2);
    const net = order.legs.length === 2 ? mids[0] - mids[1] : mids[0];
    const gap = Math.abs(order.limitPrice - net);
    const ok = gap <= Math.max(Math.abs(net) * 0.2, 0.05);
    add("price", ok, `Limit ${order.limitPrice.toFixed(2)} vs. market midpoint ${net.toFixed(2)}${ok ? "" : " (too far from the market)"}`);
  } else {
    add("price", false, "No recent option prices to compare the limit with; reload the chain");
  }

  const { maxLoss, premium, cash } = optionRisk(order, m);
  const currency = ctx.currency ?? null;
  const base = account?.currency ?? null;
  const rate = currency && base ? (currency === base ? 1 : account.rates?.[currency]) : null;
  const toBase = (v) => (Number.isFinite(rate) && rate > 0 ? v * rate : null);
  const lossBase = toBase(maxLoss);
  if (lossBase === null) {
    add("value", false, `Can't convert ${currency ?? "the option's currency"} to ${base ?? "the account currency"}`);
  } else {
    const fmt = (v) => `${v.toLocaleString("en-US", { maximumFractionDigits: 0 })} ${base}`;
    const what = order.strategy === "covered_call" ? "No loss beyond the shares you hold" : `Most it can lose ${fmt(lossBase)}`;
    add("value", lossBase <= limits.maxOrderValue, `${what}, limit ${fmt(limits.maxOrderValue)} per order`);
    add("day", sentToday + lossBase <= limits.maxDayValue, `Sent today ${fmt(sentToday)} + this order, limit ${fmt(limits.maxDayValue)} per day`);
  }

  return {
    ok: checks.every((c) => c.ok), checks, currency, baseCurrency: base, multiplier: m,
    value: premium, valueBase: lossBase, maxLoss, cash,
  };
}
