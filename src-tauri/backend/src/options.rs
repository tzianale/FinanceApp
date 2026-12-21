//! Option maths and chain helpers, free of any feed: Black-Scholes prices and
//! greeks (for the demo chain and the Scout), picking strikes near the money,
//! and the chain summary.

use crate::util::{utc_ms, DAY};
use serde::{Deserialize, Serialize};

/// Standard normal CDF (Abramowitz–Stegun 26.2.17, error < 7.5e-8).
pub fn norm_cdf(x: f64) -> f64 {
    let t = 1.0 / (1.0 + 0.2316419 * x.abs());
    let d = 0.3989422804014327 * (-x * x / 2.0).exp();
    let p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    if x >= 0.0 {
        1.0 - p
    } else {
        p
    }
}

fn norm_pdf(x: f64) -> f64 {
    0.3989422804014327 * (-x * x / 2.0).exp()
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Greeks {
    pub price: f64,
    pub delta: f64,
    pub gamma: f64,
    /// per 1 vol point
    pub vega: f64,
    /// per day
    pub theta: f64,
}

/// Black-Scholes price and greeks for a European option; `t` in years, right "C" or "P".
pub fn black_scholes(s: f64, k: f64, t: f64, sigma: f64, r: f64, right: &str) -> Greeks {
    let call = right == "C";
    if t <= 0.0 || sigma <= 0.0 {
        let intrinsic = (if call { s - k } else { k - s }).max(0.0);
        let delta = if call { if s > k { 1.0 } else { 0.0 } } else if s < k { -1.0 } else { 0.0 };
        return Greeks { price: intrinsic, delta, gamma: 0.0, vega: 0.0, theta: 0.0 };
    }
    let sqrt_t = t.sqrt();
    let d1 = ((s / k).ln() + (r + sigma * sigma / 2.0) * t) / (sigma * sqrt_t);
    let d2 = d1 - sigma * sqrt_t;
    let disc = (-r * t).exp();
    let price = if call { s * norm_cdf(d1) - k * disc * norm_cdf(d2) } else { k * disc * norm_cdf(-d2) - s * norm_cdf(-d1) };
    let delta = if call { norm_cdf(d1) } else { norm_cdf(d1) - 1.0 };
    let gamma = norm_pdf(d1) / (s * sigma * sqrt_t);
    let vega = s * norm_pdf(d1) * sqrt_t / 100.0;
    let theta_year = if call {
        -s * norm_pdf(d1) * sigma / (2.0 * sqrt_t) - r * k * disc * norm_cdf(d2)
    } else {
        -s * norm_pdf(d1) * sigma / (2.0 * sqrt_t) + r * k * disc * norm_cdf(-d2)
    };
    Greeks { price, delta, gamma, vega, theta: theta_year / 365.0 }
}

/// "20270115" → the expiry's close (16:00 New York, taken as 21:00 UTC) in ms.
pub fn expiry_time(yyyymmdd: &str) -> Option<i64> {
    if yyyymmdd.len() != 8 || !yyyymmdd.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    utc_ms(yyyymmdd[0..4].parse().ok()?, yyyymmdd[4..6].parse().ok()?, yyyymmdd[6..8].parse().ok()?, 21)
}

/// Years and whole days from now to an expiry.
pub fn time_to_expiry(yyyymmdd: &str, now: i64) -> Option<(f64, i64)> {
    let ms = (expiry_time(yyyymmdd)? - now).max(0);
    Some((ms as f64 / (365 * DAY) as f64, (ms + DAY - 1) / DAY))
}

/// Expirations that haven't passed yet, soonest first.
pub fn future_expirations(expirations: &[String], now: i64) -> Vec<String> {
    let mut out: Vec<String> = expirations.iter().filter(|e| expiry_time(e).unwrap_or(0) > now).cloned().collect();
    out.sort();
    out.dedup();
    out
}

/// The strikes around the price: up to `count` nearest, within ±`range` (0.2 = 20%).
pub fn strikes_near(strikes: &[f64], price: f64, count: usize, range: f64) -> Vec<f64> {
    if !price.is_finite() || price <= 0.0 {
        return Vec::new();
    }
    let mut near: Vec<f64> = Vec::new();
    for k in strikes {
        if (k - price).abs() / price <= range && !near.contains(k) {
            near.push(*k);
        }
    }
    near.sort_by(|a, b| (a - price).abs().total_cmp(&(b - price).abs()));
    near.truncate(count);
    near.sort_by(|a, b| a.total_cmp(b));
    near
}

/// One option in a chain, with quotes and greeks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionQuote {
    pub strike: f64,
    pub right: String,
    pub bid: Option<f64>,
    pub ask: Option<f64>,
    pub last: Option<f64>,
    pub model: Option<f64>,
    pub volume: Option<f64>,
    pub open_interest: Option<f64>,
    pub iv: Option<f64>,
    pub delta: Option<f64>,
    pub gamma: Option<f64>,
    pub vega: Option<f64>,
    pub theta: Option<f64>,
}

impl OptionQuote {
    pub fn empty(strike: f64, right: &str) -> Self {
        OptionQuote {
            strike,
            right: right.into(),
            bid: None,
            ask: None,
            last: None,
            model: None,
            volume: None,
            open_interest: None,
            iv: None,
            delta: None,
            gamma: None,
            vega: None,
            theta: None,
        }
    }
}

/// Midpoint of bid and ask when both are sound, else the last price.
pub fn mid(c: &OptionQuote) -> Option<f64> {
    let (bid, ask) = (c.bid.unwrap_or(0.0), c.ask.unwrap_or(0.0));
    if bid > 0.0 && ask > 0.0 && ask >= bid {
        return Some((bid + ask) / 2.0);
    }
    c.last.filter(|l| *l > 0.0)
}

/// Spread as a share of the midpoint.
pub fn spread_pct(c: &OptionQuote) -> Option<f64> {
    let m = mid(c).filter(|m| *m != 0.0)?;
    let (bid, ask) = (c.bid.filter(|b| *b > 0.0)?, c.ask.filter(|a| *a > 0.0)?);
    Some((ask - bid) / m * 100.0)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Active {
    pub strike: f64,
    pub right: String,
    pub volume: f64,
    pub open_interest: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainSummary {
    pub call_volume: f64,
    pub put_volume: f64,
    pub call_open_interest: f64,
    pub put_open_interest: f64,
    pub put_call_ratio: Option<f64>,
    pub most_active: Vec<Active>,
}

/// Totals and the most traded contracts of the loaded chain.
pub fn chain_summary(contracts: &[OptionQuote]) -> ChainSummary {
    let sum = |right: &str, get: &dyn Fn(&OptionQuote) -> Option<f64>| -> f64 {
        contracts.iter().filter(|c| c.right == right).map(|c| get(c).filter(|v| v.is_finite()).unwrap_or(0.0)).sum()
    };
    let call_volume = sum("C", &|c| c.volume);
    let put_volume = sum("P", &|c| c.volume);
    let mut active: Vec<&OptionQuote> = contracts.iter().filter(|c| c.volume.unwrap_or(0.0) > 0.0).collect();
    active.sort_by(|a, b| b.volume.unwrap_or(0.0).total_cmp(&a.volume.unwrap_or(0.0)));
    ChainSummary {
        call_volume,
        put_volume,
        call_open_interest: sum("C", &|c| c.open_interest),
        put_open_interest: sum("P", &|c| c.open_interest),
        put_call_ratio: (call_volume > 0.0).then(|| put_volume / call_volume),
        most_active: active
            .into_iter()
            .take(5)
            .map(|c| Active { strike: c.strike, right: c.right.clone(), volume: c.volume.unwrap_or(0.0), open_interest: c.open_interest })
            .collect(),
    }
}

/// Call and put volume and open interest for the whole stock.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainTotals {
    pub call_volume: Option<f64>,
    pub put_volume: Option<f64>,
    pub call_open_interest: Option<f64>,
    pub put_open_interest: Option<f64>,
}

/// An option chain for one expiry, as feeds return it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chain {
    pub symbol: String,
    pub currency: String,
    pub price: f64,
    pub multiplier: f64,
    pub expirations: Vec<String>,
    pub expiry: String,
    pub delayed: bool,
    pub contracts: Vec<OptionQuote>,
    pub totals: ChainTotals,
    pub implied_volatility: Option<f64>,
    pub historical_volatility: Option<f64>,
    pub at: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn black_scholes_matches_known_values() {
        // S=100, K=100, T=1, σ=0.2, r=0.04: call ≈ 9.925, put ≈ 6.004.
        let c = black_scholes(100.0, 100.0, 1.0, 0.2, 0.04, "C");
        let p = black_scholes(100.0, 100.0, 1.0, 0.2, 0.04, "P");
        assert!((c.price - 9.925).abs() < 0.01, "{}", c.price);
        assert!((p.price - 6.004).abs() < 0.01, "{}", p.price);
        assert!((c.delta - p.delta - 1.0).abs() < 1e-9);
        assert_eq!(black_scholes(110.0, 100.0, 0.0, 0.2, 0.04, "C").price, 10.0);
        assert!((norm_cdf(0.0) - 0.5).abs() < 1e-7);
    }

    #[test]
    fn expiries_and_strikes() {
        let now = utc_ms(2026, 12, 21, 12).unwrap();
        assert_eq!(time_to_expiry("20261222", now), Some((33.0 / 24.0 / 365.0, 2)));
        let exp: Vec<String> = ["20261218", "20270115", "20261224", "20261224"].iter().map(|s| s.to_string()).collect();
        assert_eq!(future_expirations(&exp, now), vec!["20261224", "20270115"]);
        let strikes: Vec<f64> = (80..=120).map(|k| k as f64).collect();
        assert_eq!(strikes_near(&strikes, 100.0, 4, 0.2), vec![98.0, 99.0, 100.0, 101.0]);
        assert!(strikes_near(&strikes, 0.0, 4, 0.2).is_empty());
    }

    #[test]
    fn mids_and_summary() {
        let mut q = OptionQuote::empty(100.0, "C");
        q.bid = Some(1.0);
        q.ask = Some(1.2);
        q.volume = Some(10.0);
        assert!((mid(&q).unwrap() - 1.1).abs() < 1e-9);
        assert!((spread_pct(&q).unwrap() - 0.2 / 1.1 * 100.0).abs() < 1e-9);
        let mut p = OptionQuote::empty(95.0, "P");
        p.last = Some(0.5);
        p.volume = Some(5.0);
        assert_eq!(mid(&p), Some(0.5));
        assert_eq!(spread_pct(&p), None);
        let s = chain_summary(&[q, p]);
        assert_eq!(s.put_call_ratio, Some(0.5));
        assert_eq!(s.most_active[0].strike, 100.0);
    }
}
