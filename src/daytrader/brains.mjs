/**
 * Brains: what decides buy, sell or hold. Every brain has the same shape,
 *   { id, name, decide(snapshot) -> Promise<{ action, quantity, limitPrice, reason }> }
 * so Claude, a rule set and your own model are interchangeable. The risk
 * gate in mandate.mjs checks every decision, whoever made it.
 * The snapshot format is documented in docs/bots.md.
 */

/**
 * A plain rule set to compare the others with: buy pullbacks in an
 * uptrend above VWAP, sell when the trend breaks or RSI runs hot.
 */
export const rulesBrain = {
  id: "rules",
  name: "Trend rules",
  async decide(s) {
    const i = { ...s.indicators };
    for (const k of ["vwap", "ema9", "ema21"]) if (i[k] !== null) i[k] = Math.round(i[k] * 100) / 100;
    const price = s.price;
    const limit = (side) => Math.round(price * (side === "buy" ? 1.001 : 0.999) * 100) / 100;
    if (i.bars < 21 || i.rsi14 === null) return { action: "hold", reason: "Not enough bars yet for the indicators." };
    if (s.position.shares > 0) {
      if (i.trend === "down" || !i.aboveVwap) return { action: "sell", quantity: s.position.shares, limitPrice: limit("sell"), reason: `Trend broke (EMA9 ${i.ema9} vs EMA21 ${i.ema21}, price ${i.aboveVwap ? "above" : "below"} VWAP ${i.vwap}).` };
      if (i.rsi14 > 75) return { action: "sell", quantity: s.position.shares, limitPrice: limit("sell"), reason: `RSI ${i.rsi14} is overbought; taking the gain.` };
      return { action: "hold", reason: `Uptrend intact, RSI ${i.rsi14}.` };
    }
    if (i.trend === "up" && i.aboveVwap && i.rsi14 > 45 && i.rsi14 < 65) {
      const quantity = Math.floor(s.limits.maxPositionValue / price);
      if (quantity < 1) return { action: "hold", reason: "Position limit is below one share." };
      return { action: "buy", quantity, limitPrice: limit("buy"), reason: `Uptrend (EMA9 over EMA21), above VWAP ${i.vwap}, RSI ${i.rsi14} leaves room.` };
    }
    return { action: "hold", reason: `No setup: trend ${i.trend}, ${i.aboveVwap ? "above" : "below"} VWAP, RSI ${i.rsi14}.` };
  },
};

/**
 * Your own model, running on this computer: the snapshot is POSTed as JSON
 * and the answer is a decision in the same JSON shape.
 */
export function httpBrain(url, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  return {
    id: "http",
    name: "My model",
    async decide(snapshot) {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(snapshot),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`Your model answered ${res.status}.`);
      return res.json();
    },
  };
}
