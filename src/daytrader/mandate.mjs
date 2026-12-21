/**
 * The DayTrader's mandate (what you allow it to do) and the risk gate every
 * decision passes before it becomes an order. The gate is code, not a
 * prompt: a brain can't talk its way past it.
 */

export const INTERVALS = [1, 5, 15, 30];

export const DEFAULT_MANDATE = {
  symbols: [],
  brain: "claude", // "claude" | "rules" | "http"
  url: "",
  intervalMin: 15,
  maxPositionValue: 2000, // per stock, in the stock's currency
  maxTradesPerDay: 6, // orders sent, all stocks together
  dailyLossStop: 200, // in the account's base currency: stop and close everything at this loss
  flattenMinutes: 10, // close positions this long before the market closes
};

const clampNum = (v, lo, hi, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

/** Checks a mandate from the window; symbols must be on the watchlist. */
export function normalizeMandate(input, { allowedSymbols = [] } = {}) {
  const m = { ...DEFAULT_MANDATE, ...(input ?? {}) };
  const symbols = [...new Set((Array.isArray(m.symbols) ? m.symbols : []).map((s) => String(s).toUpperCase()))];
  if (!symbols.length) return { error: "Pick at least one stock." };
  if (symbols.length > 5) return { error: "Pick at most five stocks." };
  const unknown = symbols.filter((s) => !allowedSymbols.includes(s));
  if (unknown.length) return { error: `${unknown.join(", ")} isn't on your watchlist.` };
  if (!["claude", "rules", "http"].includes(m.brain)) return { error: "Unknown decision maker." };
  let url = "";
  if (m.brain === "http") {
    try {
      const u = new URL(String(m.url));
      if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) throw new Error();
      url = u.href;
    } catch {
      return { error: "Your model's address must be on this computer, like http://127.0.0.1:8000/decide." };
    }
  }
  return {
    mandate: {
      symbols,
      brain: m.brain,
      url,
      intervalMin: INTERVALS.includes(Number(m.intervalMin)) ? Number(m.intervalMin) : DEFAULT_MANDATE.intervalMin,
      maxPositionValue: Math.round(clampNum(m.maxPositionValue, 50, 1_000_000, DEFAULT_MANDATE.maxPositionValue)),
      maxTradesPerDay: Math.round(clampNum(m.maxTradesPerDay, 1, 100, DEFAULT_MANDATE.maxTradesPerDay)),
      dailyLossStop: Math.round(clampNum(m.dailyLossStop, 10, 1_000_000, DEFAULT_MANDATE.dailyLossStop)),
      flattenMinutes: Math.round(clampNum(m.flattenMinutes, 2, 120, DEFAULT_MANDATE.flattenMinutes)),
    },
  };
}

/** Shape check on what a brain returned; anything odd becomes a hold. */
export function parseDecision(raw) {
  const action = String(raw?.action ?? "").toLowerCase();
  if (!["buy", "sell", "hold"].includes(action)) return { error: "The decision had no valid action (buy, sell or hold)." };
  const reason = String(raw?.reason ?? "").trim().slice(0, 400);
  if (action === "hold") return { decision: { action, quantity: 0, limitPrice: null, reason } };
  const quantity = Number(raw?.quantity);
  const limitPrice = Number(raw?.limitPrice ?? raw?.limit_price);
  if (!Number.isInteger(quantity) || quantity <= 0) return { error: "The decision's quantity must be a whole number above zero." };
  if (!(limitPrice > 0)) return { error: "The decision's limit price must be above zero." };
  return { decision: { action, quantity, limitPrice: Math.round(limitPrice * 100) / 100, reason } };
}

/**
 * The risk gate. Returns the order to send (quantity may be cut to fit),
 * or why nothing goes out.
 * @param {{ price, position, tradesToday, pending, closing, mandate }} ctx
 *   position: shares the DayTrader holds in this stock (it never shorts)
 *   pending: an order for this stock is still working
 *   closing: inside the flatten window before the close
 */
export function vetDecision(decision, ctx) {
  const { price, position, tradesToday, pending, closing, mandate } = ctx;
  if (decision.action === "hold") return { ok: false, held: true, reason: "Hold" };
  if (pending) return { ok: false, reason: "An order for this stock is still working" };
  if (tradesToday >= mandate.maxTradesPerDay) return { ok: false, reason: `Used all ${mandate.maxTradesPerDay} trades for today` };
  if (!(price > 0)) return { ok: false, reason: "No current price" };
  // Limits within 1% of the price: close enough to fill, far enough from a typo.
  if (Math.abs(decision.limitPrice - price) / price > 0.01) {
    return { ok: false, reason: `Limit ${decision.limitPrice} is more than 1% from the price ${price}` };
  }
  if (decision.action === "sell") {
    if (position <= 0) return { ok: false, reason: "Nothing to sell; the DayTrader doesn't short" };
    return { ok: true, order: { side: "sell", quantity: Math.min(decision.quantity, position), limitPrice: decision.limitPrice } };
  }
  if (closing) return { ok: false, reason: "No new buys this close to the market close" };
  const room = Math.floor((mandate.maxPositionValue - position * price) / decision.limitPrice);
  if (room <= 0) return { ok: false, reason: `Already at the ${mandate.maxPositionValue} position limit` };
  const quantity = Math.min(decision.quantity, room);
  return { ok: true, order: { side: "buy", quantity, limitPrice: decision.limitPrice }, cut: quantity < decision.quantity };
}
