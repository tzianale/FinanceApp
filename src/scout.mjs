/**
 * Options Scout: turns a view on a stock ("up over a month, at most 500 at
 * risk") into priced candidate trades from its option chains. All numbers
 * come from here; Claude only compares and explains the candidates.
 * Every strategy has a known maximum loss.
 */
import { mid, spreadPct, normCdf, timeToExpiry } from "./options.mjs";

export const VIEWS = ["up", "down", "sideways"];
export const HORIZONS = { "1W": 7, "2W": 14, "1M": 30, "2M": 60, "3M": 90 };

export const STRATEGIES = {
  long_call: { label: "Buy a call", views: ["up"] },
  bull_call_spread: { label: "Bull call spread", views: ["up"] },
  long_put: { label: "Buy a put", views: ["down"] },
  bear_put_spread: { label: "Bear put spread", views: ["down"] },
  cash_secured_put: { label: "Cash-secured put", views: ["up", "sideways"] },
  covered_call: { label: "Covered call", views: ["sideways", "up"] },
};

const R = 0.04;

/** Contracts worth considering: priced, not too wide, and traded or open. */
export function isLiquid(c) {
  const m = mid(c);
  const spread = spreadPct(c);
  return m !== null && m >= 0.05 && spread !== null && spread <= 25 && ((c.openInterest ?? 0) >= 20 || (c.volume ?? 0) >= 20);
}

/** Chance the stock ends above (or below) a price at expiry, lognormal with the given volatility. */
export function probBeyond(S, X, years, sigma, above) {
  if (years <= 0 || sigma <= 0) return above ? (S > X ? 1 : 0) : S < X ? 1 : 0;
  const d2 = (Math.log(S / X) + (R - (sigma * sigma) / 2) * years) / (sigma * Math.sqrt(years));
  return above ? normCdf(d2) : normCdf(-d2);
}

/** Expirations closest to the horizon: the last before it and the first after. */
export function pickExpiries(expirations, days, now = Date.now()) {
  const withDays = expirations.map((e) => ({ e, d: timeToExpiry(e, now)?.days ?? 0 })).filter((x) => x.d >= 2);
  const before = withDays.filter((x) => x.d <= days).at(-1);
  const after = withDays.find((x) => x.d > days);
  return [...new Set([before?.e, after?.e].filter(Boolean))];
}

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * Candidates for one chain.
 * @param {object} chain from getOptionChain
 * @param {{ view, maxRisk, sharesHeld?: number, now?: number }} request maxRisk in the chain's currency
 */
export function candidatesFor(chain, { view, maxRisk, sharesHeld = 0, now = Date.now() }) {
  const S = chain.price;
  const m = chain.multiplier || 100;
  const t = timeToExpiry(chain.expiry, now);
  if (!t || t.days < 1) return [];
  const T = t.years;
  const volOf = (c) => (c.iv > 0 ? c.iv : chain.impliedVolatility > 0 ? chain.impliedVolatility : 0.3);
  const atmVol = chain.impliedVolatility > 0 ? chain.impliedVolatility : 0.3;
  const sd = atmVol * Math.sqrt(T); // one standard deviation, as a share of the price
  const calls = chain.contracts.filter((c) => c.right === "C" && isLiquid(c)).sort((a, b) => a.strike - b.strike);
  const puts = chain.contracts.filter((c) => c.right === "P" && isLiquid(c)).sort((a, b) => a.strike - b.strike);
  const leg = (action, c) => ({ action, right: c.right, strike: c.strike, expiry: chain.expiry, bid: c.bid, ask: c.ask, mid: round2(mid(c)) });
  const out = [];

  const add = (strategy, legs, perContract, extra = {}) => {
    if (!STRATEGIES[strategy].views.includes(view)) return;
    const covered = strategy === "covered_call";
    if (!covered && !(perContract.maxLoss > 0)) return;
    const contracts = covered ? Math.min(Math.floor(sharesHeld / m), 10) : Math.floor(maxRisk / perContract.maxLoss);
    if (contracts < 1) return;
    const legsAll = legs.map((l) => chain.contracts.find((c) => c.strike === l.strike && c.right === l.right));
    out.push({
      id: `${strategy}:${chain.expiry}:${legs.map((l) => `${l.action[0]}${l.strike}${l.right}`).join("/")}`,
      strategy,
      label: STRATEGIES[strategy].label,
      symbol: chain.symbol,
      currency: chain.currency,
      expiry: chain.expiry,
      days: t.days,
      legs,
      contracts,
      multiplier: m,
      ...perContract,
      total: {
        cost: round2(perContract.net * m * contracts),
        maxLoss: round2(perContract.maxLoss * contracts),
        maxGain: perContract.maxGain === null ? null : round2(perContract.maxGain * contracts),
      },
      worstSpreadPct: round2(Math.max(...legsAll.map((c) => spreadPct(c) ?? 0))),
      minOpenInterest: Math.min(...legsAll.map((c) => c.openInterest ?? 0)),
      ...extra,
    });
  };

  // Buy a call: strikes from just below the price to 10% above.
  for (const c of calls.filter((c) => c.strike >= S * 0.97 && c.strike <= S * 1.1)) {
    const debit = round2(mid(c));
    const be = c.strike + debit;
    const target = S * Math.exp(sd);
    add("long_call", [leg("buy", c)], {
      net: round2(debit), kind: "debit", maxLoss: debit * m, maxGain: null, breakeven: round2(be),
      pop: probBeyond(S, be, T, volOf(c), true), gainAtMove: (Math.max(0, target - c.strike) - debit) * m,
    });
  }
  // Buy a put: strikes from 10% below to just above.
  for (const p of puts.filter((p) => p.strike >= S * 0.9 && p.strike <= S * 1.03)) {
    const debit = round2(mid(p));
    const be = p.strike - debit;
    const target = S * Math.exp(-sd);
    add("long_put", [leg("buy", p)], {
      net: round2(debit), kind: "debit", maxLoss: debit * m, maxGain: be * m, breakeven: round2(be),
      pop: probBeyond(S, be, T, volOf(p), false), gainAtMove: (Math.max(0, p.strike - target) - debit) * m,
    });
  }
  // Bull call spread: buy near the money, sell one to four strikes higher.
  for (const low of calls.filter((c) => c.strike >= S * 0.97 && c.strike <= S * 1.03)) {
    for (const high of calls.filter((c) => c.strike > low.strike).slice(0, 4)) {
      const debit = round2(mid(low) - mid(high));
      const width = high.strike - low.strike;
      if (debit <= 0 || debit >= width) continue;
      const be = low.strike + debit;
      const target = S * Math.exp(sd);
      add("bull_call_spread", [leg("buy", low), leg("sell", high)], {
        net: round2(debit), kind: "debit", maxLoss: debit * m, maxGain: (width - debit) * m, breakeven: round2(be),
        pop: probBeyond(S, be, T, volOf(low), true), gainAtMove: (Math.min(width, Math.max(0, target - low.strike)) - debit) * m,
      });
    }
  }
  // Bear put spread: buy near the money, sell one to four strikes lower.
  for (const highP of puts.filter((p) => p.strike >= S * 0.97 && p.strike <= S * 1.03)) {
    for (const lowP of puts.filter((p) => p.strike < highP.strike).slice(-4)) {
      const debit = round2(mid(highP) - mid(lowP));
      const width = highP.strike - lowP.strike;
      if (debit <= 0 || debit >= width) continue;
      const be = highP.strike - debit;
      const target = S * Math.exp(-sd);
      add("bear_put_spread", [leg("buy", highP), leg("sell", lowP)], {
        net: round2(debit), kind: "debit", maxLoss: debit * m, maxGain: (width - debit) * m, breakeven: round2(be),
        pop: probBeyond(S, be, T, volOf(highP), false), gainAtMove: (Math.min(width, Math.max(0, highP.strike - target)) - debit) * m,
      });
    }
  }
  // Cash-secured put: sell a put 1–12% below the price; the most it can lose is owning the stock at the strike.
  for (const p of puts.filter((p) => p.strike >= S * 0.88 && p.strike <= S * 0.99)) {
    const credit = round2(mid(p));
    const be = p.strike - credit;
    add("cash_secured_put", [leg("sell", p)], {
      net: round2(credit), kind: "credit", maxLoss: be * m, maxGain: credit * m, breakeven: round2(be),
      pop: probBeyond(S, be, T, volOf(p), true), gainAtMove: credit * m, cashNeeded: p.strike * m,
    });
  }
  // Covered call: only with at least 100 shares; sell a call 0–10% above the price.
  if (sharesHeld >= m) {
    for (const c of calls.filter((c) => c.strike >= S && c.strike <= S * 1.1)) {
      const credit = round2(mid(c));
      add("covered_call", [leg("sell", c)], {
        // The option adds no loss beyond the shares you hold; its cost is giving up gains above the strike.
        net: round2(credit), kind: "credit", maxLoss: 0, maxGain: (c.strike - S + credit) * m, breakeven: round2(S - credit),
        pop: probBeyond(S, S - credit, T, volOf(c), true), gainAtMove: credit * m, capsAt: c.strike,
      });
    }
  }

  for (const c of out) {
    // Covered calls risk nothing extra; judge them by premium as a share of the stock's value.
    const reward = c.strategy === "covered_call" ? (c.net / c.legs[0].strike) * 100 : c.gainAtMove / c.maxLoss;
    c.pop = round2(c.pop * 100) / 100;
    c.score = round2(0.55 * c.pop + 0.45 * Math.max(0, Math.min(reward, 3)) / 3 - c.worstSpreadPct / 200);
  }
  return out;
}

/**
 * The shortlist over one or two expiries: the best two of each strategy,
 * at most `limit` in all, best first.
 */
export function shortlist(chains, request, limit = 6) {
  const all = chains.flatMap((chain) => candidatesFor(chain, request));
  const byStrategy = new Map();
  for (const c of all.sort((a, b) => b.score - a.score)) {
    const list = byStrategy.get(c.strategy) ?? [];
    if (list.length < 2) list.push(c);
    byStrategy.set(c.strategy, list);
  }
  return [...byStrategy.values()].flat().sort((a, b) => b.score - a.score).slice(0, limit);
}

/** The market around the trade: volatility, expected move, and whether options look rich or cheap. */
export function scoutContext(chain, days) {
  const iv = chain.impliedVolatility > 0 ? chain.impliedVolatility : null;
  const hv = chain.historicalVolatility > 0 ? chain.historicalVolatility : null;
  const expectedMove = iv ? chain.price * iv * Math.sqrt(days / 365) : null;
  const ratio = iv && hv ? iv / hv : null;
  return {
    price: chain.price,
    currency: chain.currency,
    impliedVolatility: iv,
    historicalVolatility: hv,
    ivToHv: ratio ? round2(ratio) : null,
    optionsLook: ratio === null ? "unknown" : ratio > 1.2 ? "expensive" : ratio < 0.85 ? "cheap" : "fairly priced",
    expectedMove: expectedMove ? round2(expectedMove) : null,
  };
}
