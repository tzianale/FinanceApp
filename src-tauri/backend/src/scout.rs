//! Options Scout: turns a view on a stock ("up over a month, at most 500 at
//! risk") into priced candidate trades from its option chains. All numbers
//! come from here; Claude only compares and explains the candidates. Every
//! strategy has a known maximum loss.

use crate::options::{mid, norm_cdf, spread_pct, time_to_expiry, Chain, OptionQuote};
use crate::util::round2;
use serde::{Deserialize, Serialize};

pub const VIEWS: &[&str] = &["up", "down", "sideways"];
pub const HORIZONS: &[(&str, i64)] = &[("1W", 7), ("2W", 14), ("1M", 30), ("2M", 60), ("3M", 90)];

pub fn horizon_days(h: &str) -> Option<i64> {
    HORIZONS.iter().find(|x| x.0 == h).map(|x| x.1)
}

/// (id, label, views)
const STRATEGIES: &[(&str, &str, &[&str])] = &[
    ("long_call", "Buy a call", &["up"]),
    ("bull_call_spread", "Bull call spread", &["up"]),
    ("long_put", "Buy a put", &["down"]),
    ("bear_put_spread", "Bear put spread", &["down"]),
    ("cash_secured_put", "Cash-secured put", &["up", "sideways"]),
    ("covered_call", "Covered call", &["sideways", "up"]),
];

const R: f64 = 0.04;

/// Contracts worth considering: priced, not too wide, and traded or open.
pub fn is_liquid(c: &OptionQuote) -> bool {
    let (Some(m), Some(spread)) = (mid(c), spread_pct(c)) else { return false };
    m >= 0.05 && spread <= 25.0 && (c.open_interest.unwrap_or(0.0) >= 20.0 || c.volume.unwrap_or(0.0) >= 20.0)
}

/// Chance the stock ends above (or below) a price at expiry, lognormal with the given volatility.
pub fn prob_beyond(s: f64, x: f64, years: f64, sigma: f64, above: bool) -> f64 {
    if years <= 0.0 || sigma <= 0.0 {
        return if above { (s > x) as u8 as f64 } else { (s < x) as u8 as f64 };
    }
    let d2 = ((s / x).ln() + (R - sigma * sigma / 2.0) * years) / (sigma * years.sqrt());
    if above {
        norm_cdf(d2)
    } else {
        norm_cdf(-d2)
    }
}

/// Expirations closest to the horizon: the last before it and the first after.
pub fn pick_expiries(expirations: &[String], days: i64, now: i64) -> Vec<String> {
    let with_days: Vec<(&String, i64)> = expirations.iter().map(|e| (e, time_to_expiry(e, now).map(|t| t.1).unwrap_or(0))).filter(|x| x.1 >= 2).collect();
    let before = with_days.iter().filter(|x| x.1 <= days).last().map(|x| x.0.clone());
    let after = with_days.iter().find(|x| x.1 > days).map(|x| x.0.clone());
    let mut out = Vec::new();
    for e in [before, after].into_iter().flatten() {
        if !out.contains(&e) {
            out.push(e);
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CandidateLeg {
    pub action: String,
    pub right: String,
    pub strike: f64,
    pub expiry: String,
    pub bid: Option<f64>,
    pub ask: Option<f64>,
    pub mid: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    pub cost: f64,
    pub max_loss: f64,
    pub max_gain: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: String,
    pub strategy: String,
    pub label: String,
    pub symbol: String,
    pub currency: String,
    pub expiry: String,
    pub days: i64,
    pub legs: Vec<CandidateLeg>,
    pub contracts: i64,
    pub multiplier: f64,
    pub net: f64,
    pub kind: String,
    pub max_loss: f64,
    pub max_gain: Option<f64>,
    pub breakeven: f64,
    pub pop: f64,
    pub gain_at_move: f64,
    pub total: Totals,
    pub worst_spread_pct: f64,
    pub min_open_interest: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cash_needed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caps_at: Option<f64>,
    pub score: f64,
}

/// Per-contract figures of one trade.
struct PerContract {
    net: f64,
    kind: &'static str,
    max_loss: f64,
    max_gain: Option<f64>,
    breakeven: f64,
    pop: f64,
    gain_at_move: f64,
    cash_needed: Option<f64>,
    caps_at: Option<f64>,
}

/// Candidates for one chain. `max_risk` is in the chain's currency.
pub fn candidates_for(chain: &Chain, view: &str, max_risk: f64, shares_held: f64, now: i64) -> Vec<Candidate> {
    let s = chain.price;
    let m = if chain.multiplier > 0.0 { chain.multiplier } else { 100.0 };
    let Some((years, days)) = time_to_expiry(&chain.expiry, now).filter(|t| t.1 >= 1) else { return Vec::new() };
    let t = years;
    let chain_iv = chain.implied_volatility.filter(|v| *v > 0.0);
    let vol_of = |c: &OptionQuote| c.iv.filter(|v| *v > 0.0).or(chain_iv).unwrap_or(0.3);
    let atm_vol = chain_iv.unwrap_or(0.3);
    let sd = atm_vol * t.sqrt(); // one standard deviation, as a share of the price
    let mut calls: Vec<&OptionQuote> = chain.contracts.iter().filter(|c| c.right == "C" && is_liquid(c)).collect();
    let mut puts: Vec<&OptionQuote> = chain.contracts.iter().filter(|c| c.right == "P" && is_liquid(c)).collect();
    calls.sort_by(|a, b| a.strike.total_cmp(&b.strike));
    puts.sort_by(|a, b| a.strike.total_cmp(&b.strike));
    let leg = |action: &str, c: &OptionQuote| CandidateLeg {
        action: action.into(),
        right: c.right.clone(),
        strike: c.strike,
        expiry: chain.expiry.clone(),
        bid: c.bid,
        ask: c.ask,
        mid: round2(mid(c).unwrap_or(0.0)),
    };
    let mut out: Vec<Candidate> = Vec::new();
    let mut add = |strategy: &str, legs: Vec<CandidateLeg>, p: PerContract| {
        let (_, label, views) = STRATEGIES.iter().find(|x| x.0 == strategy).unwrap();
        if !views.contains(&view) {
            return;
        }
        let covered = strategy == "covered_call";
        if !covered && !(p.max_loss > 0.0) {
            return;
        }
        let contracts = if covered { ((shares_held / m).floor() as i64).min(10) } else { (max_risk / p.max_loss).floor() as i64 };
        if contracts < 1 {
            return;
        }
        let quotes: Vec<&OptionQuote> = legs.iter().filter_map(|l| chain.contracts.iter().find(|c| c.strike == l.strike && c.right == l.right)).collect();
        let n = contracts as f64;
        out.push(Candidate {
            id: format!(
                "{strategy}:{}:{}",
                chain.expiry,
                legs.iter().map(|l| format!("{}{}{}", &l.action[..1], crate::util::js_num(l.strike), l.right)).collect::<Vec<_>>().join("/")
            ),
            strategy: strategy.into(),
            label: label.to_string(),
            symbol: chain.symbol.clone(),
            currency: chain.currency.clone(),
            expiry: chain.expiry.clone(),
            days,
            legs,
            contracts,
            multiplier: m,
            net: p.net,
            kind: p.kind.into(),
            max_loss: p.max_loss,
            max_gain: p.max_gain,
            breakeven: p.breakeven,
            pop: p.pop,
            gain_at_move: p.gain_at_move,
            total: Totals { cost: round2(p.net * m * n), max_loss: round2(p.max_loss * n), max_gain: p.max_gain.map(|g| round2(g * n)) },
            worst_spread_pct: round2(quotes.iter().map(|c| spread_pct(c).unwrap_or(0.0)).fold(f64::NEG_INFINITY, f64::max)),
            min_open_interest: quotes.iter().map(|c| c.open_interest.unwrap_or(0.0)).fold(f64::INFINITY, f64::min),
            cash_needed: p.cash_needed,
            caps_at: p.caps_at,
            score: 0.0,
        });
    };

    // Buy a call: strikes from just below the price to 10% above.
    for c in calls.iter().filter(|c| c.strike >= s * 0.97 && c.strike <= s * 1.1) {
        let debit = round2(mid(c).unwrap_or(0.0));
        let be = c.strike + debit;
        let target = s * sd.exp();
        add("long_call", vec![leg("buy", c)], PerContract {
            net: round2(debit), kind: "debit", max_loss: debit * m, max_gain: None, breakeven: round2(be),
            pop: prob_beyond(s, be, t, vol_of(c), true), gain_at_move: ((target - c.strike).max(0.0) - debit) * m, cash_needed: None, caps_at: None,
        });
    }
    // Buy a put: strikes from 10% below to just above.
    for p in puts.iter().filter(|p| p.strike >= s * 0.9 && p.strike <= s * 1.03) {
        let debit = round2(mid(p).unwrap_or(0.0));
        let be = p.strike - debit;
        let target = s * (-sd).exp();
        add("long_put", vec![leg("buy", p)], PerContract {
            net: round2(debit), kind: "debit", max_loss: debit * m, max_gain: Some(be * m), breakeven: round2(be),
            pop: prob_beyond(s, be, t, vol_of(p), false), gain_at_move: ((p.strike - target).max(0.0) - debit) * m, cash_needed: None, caps_at: None,
        });
    }
    // Bull call spread: buy near the money, sell one to four strikes higher.
    for low in calls.iter().filter(|c| c.strike >= s * 0.97 && c.strike <= s * 1.03) {
        for high in calls.iter().filter(|c| c.strike > low.strike).take(4) {
            let debit = round2(mid(low).unwrap_or(0.0) - mid(high).unwrap_or(0.0));
            let width = high.strike - low.strike;
            if debit <= 0.0 || debit >= width {
                continue;
            }
            let be = low.strike + debit;
            let target = s * sd.exp();
            add("bull_call_spread", vec![leg("buy", low), leg("sell", high)], PerContract {
                net: round2(debit), kind: "debit", max_loss: debit * m, max_gain: Some((width - debit) * m), breakeven: round2(be),
                pop: prob_beyond(s, be, t, vol_of(low), true), gain_at_move: (width.min((target - low.strike).max(0.0)) - debit) * m, cash_needed: None, caps_at: None,
            });
        }
    }
    // Bear put spread: buy near the money, sell one to four strikes lower.
    for high_p in puts.iter().filter(|p| p.strike >= s * 0.97 && p.strike <= s * 1.03) {
        let lower: Vec<&&OptionQuote> = puts.iter().filter(|p| p.strike < high_p.strike).collect();
        for low_p in &lower[lower.len().saturating_sub(4)..] {
            let debit = round2(mid(high_p).unwrap_or(0.0) - mid(low_p).unwrap_or(0.0));
            let width = high_p.strike - low_p.strike;
            if debit <= 0.0 || debit >= width {
                continue;
            }
            let be = high_p.strike - debit;
            let target = s * (-sd).exp();
            add("bear_put_spread", vec![leg("buy", high_p), leg("sell", low_p)], PerContract {
                net: round2(debit), kind: "debit", max_loss: debit * m, max_gain: Some((width - debit) * m), breakeven: round2(be),
                pop: prob_beyond(s, be, t, vol_of(high_p), false), gain_at_move: (width.min((high_p.strike - target).max(0.0)) - debit) * m, cash_needed: None, caps_at: None,
            });
        }
    }
    // Cash-secured put: sell a put 1–12% below the price; the most it can lose is owning the stock at the strike.
    for p in puts.iter().filter(|p| p.strike >= s * 0.88 && p.strike <= s * 0.99) {
        let credit = round2(mid(p).unwrap_or(0.0));
        let be = p.strike - credit;
        add("cash_secured_put", vec![leg("sell", p)], PerContract {
            net: round2(credit), kind: "credit", max_loss: be * m, max_gain: Some(credit * m), breakeven: round2(be),
            pop: prob_beyond(s, be, t, vol_of(p), true), gain_at_move: credit * m, cash_needed: Some(p.strike * m), caps_at: None,
        });
    }
    // Covered call: only with at least 100 shares; sell a call 0–10% above the price.
    if shares_held >= m {
        for c in calls.iter().filter(|c| c.strike >= s && c.strike <= s * 1.1) {
            let credit = round2(mid(c).unwrap_or(0.0));
            // The option adds no loss beyond the shares held; its cost is giving up gains above the strike.
            add("covered_call", vec![leg("sell", c)], PerContract {
                net: round2(credit), kind: "credit", max_loss: 0.0, max_gain: Some((c.strike - s + credit) * m), breakeven: round2(s - credit),
                pop: prob_beyond(s, s - credit, t, vol_of(c), true), gain_at_move: credit * m, cash_needed: None, caps_at: Some(c.strike),
            });
        }
    }

    for c in &mut out {
        // Covered calls risk nothing extra; judge them by premium as a share of the stock's value.
        let reward = if c.strategy == "covered_call" { c.net / c.legs[0].strike * 100.0 } else { c.gain_at_move / c.max_loss };
        c.pop = round2(c.pop * 100.0) / 100.0;
        c.score = round2(0.55 * c.pop + 0.45 * reward.clamp(0.0, 3.0) / 3.0 - c.worst_spread_pct / 200.0);
    }
    out
}

/// The shortlist over one or two expiries: the best two of each strategy,
/// at most `limit` in all, best first.
pub fn shortlist(chains: &[Chain], view: &str, max_risk: f64, shares_held: f64, now: i64, limit: usize) -> Vec<Candidate> {
    let mut all: Vec<Candidate> = chains.iter().flat_map(|c| candidates_for(c, view, max_risk, shares_held, now)).collect();
    all.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut kept: Vec<Candidate> = Vec::new();
    for c in all {
        if kept.iter().filter(|k| k.strategy == c.strategy).count() < 2 {
            kept.push(c);
        }
    }
    kept.sort_by(|a, b| b.score.total_cmp(&a.score));
    kept.truncate(limit);
    kept
}

/// The market around the trade: volatility, expected move, and whether options look rich or cheap.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub price: f64,
    pub currency: String,
    pub implied_volatility: Option<f64>,
    pub historical_volatility: Option<f64>,
    pub iv_to_hv: Option<f64>,
    pub options_look: String,
    pub expected_move: Option<f64>,
}

pub fn scout_context(chain: &Chain, days: i64) -> Context {
    let iv = chain.implied_volatility.filter(|v| *v > 0.0);
    let hv = chain.historical_volatility.filter(|v| *v > 0.0);
    let expected = iv.map(|iv| chain.price * iv * (days as f64 / 365.0).sqrt());
    let ratio = iv.zip(hv).map(|(i, h)| i / h);
    Context {
        price: chain.price,
        currency: chain.currency.clone(),
        implied_volatility: iv,
        historical_volatility: hv,
        iv_to_hv: ratio.map(round2),
        options_look: match ratio {
            None => "unknown",
            Some(r) if r > 1.2 => "expensive",
            Some(r) if r < 0.85 => "cheap",
            _ => "fairly priced",
        }
        .into(),
        expected_move: expected.filter(|v| *v != 0.0).map(round2),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::demo::demo_chain;
    use crate::util::{now_ms, DAY};

    fn chain(index: usize) -> Chain {
        let now = now_ms();
        let first = demo_chain("AAPL", 230.0, None, now).unwrap();
        demo_chain("AAPL", 230.0, Some(&first.expirations[index]), now).unwrap()
    }

    #[test]
    fn expiries_around_the_horizon() {
        let now = now_ms();
        let day = |d: i64| crate::util::iso(now + d * DAY)[..10].replace('-', "");
        let exps: Vec<String> = [0, 5, 12, 33, 61].iter().map(|d| day(*d)).collect();
        assert_eq!(pick_expiries(&exps, 30, now), vec![exps[2].clone(), exps[3].clone()]);
        assert_eq!(pick_expiries(&exps, 3, now), vec![exps[1].clone()], "expiries under 2 days are skipped");
    }

    #[test]
    fn probability_is_symmetric_and_sane() {
        let up = prob_beyond(100.0, 100.0, 0.25, 0.3, true);
        let down = prob_beyond(100.0, 100.0, 0.25, 0.3, false);
        assert!((up + down - 1.0).abs() < 1e-7);
        assert!(prob_beyond(100.0, 130.0, 0.1, 0.2, true) < 0.05);
    }

    #[test]
    fn bullish_candidates_fit_the_budget() {
        let chain = chain(3);
        let list = candidates_for(&chain, "up", 800.0, 0.0, now_ms());
        assert!(!list.is_empty());
        assert!(list.iter().any(|c| c.strategy == "long_call") && list.iter().any(|c| c.strategy == "bull_call_spread"));
        assert!(!list.iter().any(|c| c.strategy == "long_put" || c.strategy == "covered_call"));
        for c in &list {
            assert!(c.contracts >= 1);
            assert!(c.total.max_loss <= 800.0 + 1e-6, "{} within budget", c.id);
            assert!(c.pop > 0.0 && c.pop < 1.0);
            if c.strategy == "bull_call_spread" {
                let (buy, sell) = (&c.legs[0], &c.legs[1]);
                assert!(buy.action == "buy" && sell.action == "sell" && sell.strike > buy.strike);
                assert!((c.max_loss + c.max_gain.unwrap() - (sell.strike - buy.strike) * 100.0).abs() < 1e-6);
                assert!((c.breakeven - (buy.strike + c.net)).abs() <= 0.011);
            }
            if c.strategy == "long_call" {
                assert_eq!(c.max_gain, None);
            }
        }
        for q in chain.contracts.iter().filter(|q| !is_liquid(q)) {
            assert!(!list.iter().any(|c| c.legs.iter().any(|l| l.strike == q.strike && l.right == q.right)));
        }
    }

    #[test]
    fn bearish_sideways_and_covered_calls() {
        let chain = chain(3);
        let now = now_ms();
        let bear = candidates_for(&chain, "down", 1000.0, 0.0, now);
        assert!(!bear.is_empty() && bear.iter().all(|c| c.strategy == "long_put" || c.strategy == "bear_put_spread"));
        let flat = candidates_for(&chain, "sideways", 30_000.0, 250.0, now);
        let cc: Vec<&Candidate> = flat.iter().filter(|c| c.strategy == "covered_call").collect();
        assert!(!cc.is_empty() && cc.iter().all(|c| c.contracts == 2 && c.legs[0].action == "sell" && c.legs[0].right == "C"));
        assert!(flat.iter().any(|c| c.strategy == "cash_secured_put"));
        assert!(candidates_for(&chain, "up", 1.0, 0.0, now).is_empty());
    }

    #[test]
    fn shortlist_and_context() {
        let chain = chain(3);
        let list = shortlist(std::slice::from_ref(&chain), "up", 2000.0, 0.0, now_ms(), 6);
        assert!(list.len() <= 6);
        for c in &list {
            assert!(list.iter().filter(|x| x.strategy == c.strategy).count() <= 2);
        }
        assert!(list.windows(2).all(|w| w[0].score >= w[1].score));
        let ctx = scout_context(&chain, 30);
        assert_eq!(ctx.options_look, "fairly priced");
        assert!(ctx.expected_move.unwrap() > 0.0);
    }
}
