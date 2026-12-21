//! Price history: chart ranges, bar parsing and the demo's made-up bars.
//! A bar is { t: ms since epoch, o, h, l, c }.

use crate::util::{utc_ms, DAY, HOUR, MINUTE};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Bar {
    pub t: i64,
    pub o: f64,
    pub h: f64,
    pub l: f64,
    pub c: f64,
}

/// A chart range: TWS's durationStr and barSizeSetting, how the demo spreads
/// its bars, and how long a loaded history stays fresh.
pub struct Range {
    pub id: &'static str,
    pub ibkr: (&'static str, &'static str),
    pub span: i64,
    pub bars: usize,
    pub cache_ms: i64,
}

pub const RANGES: &[Range] = &[
    Range { id: "1D", ibkr: ("1 D", "5 mins"), span: 6 * HOUR + 30 * MINUTE, bars: 78, cache_ms: MINUTE },
    Range { id: "1W", ibkr: ("1 W", "30 mins"), span: 7 * DAY, bars: 65, cache_ms: 5 * MINUTE },
    Range { id: "1M", ibkr: ("1 M", "1 hour"), span: 30 * DAY, bars: 150, cache_ms: 30 * MINUTE },
    Range { id: "6M", ibkr: ("6 M", "1 day"), span: 182 * DAY, bars: 126, cache_ms: HOUR },
    Range { id: "1Y", ibkr: ("1 Y", "1 day"), span: 365 * DAY, bars: 252, cache_ms: HOUR },
    Range { id: "5Y", ibkr: ("5 Y", "1 week"), span: 5 * 365 * DAY, bars: 260, cache_ms: HOUR },
];

pub fn range(id: &str) -> Option<&'static Range> {
    RANGES.iter().find(|r| r.id == id)
}

pub fn range_ids() -> Vec<&'static str> {
    RANGES.iter().map(|r| r.id).collect()
}

/// The time of an IBKR bar: epoch seconds for intraday bars (formatDate 2),
/// "yyyyMMdd" for daily and weekly ones (taken as noon UTC).
pub fn parse_ibkr_time(value: &str) -> Option<i64> {
    let text = value.trim();
    if (9..=10).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit()) {
        return text.parse::<i64>().ok().map(|s| s * 1000);
    }
    if text.len() >= 8 && text[..8].bytes().all(|b| b.is_ascii_digit()) {
        let y = text[0..4].parse().ok()?;
        let m = text[4..6].parse().ok()?;
        let d = text[6..8].parse().ok()?;
        return utc_ms(y, m, d, 12);
    }
    None
}

/// Keeps valid bars, oldest first, one per timestamp.
pub fn clean_bars(bars: &[Bar]) -> Vec<Bar> {
    let mut by_time: std::collections::BTreeMap<i64, Bar> = Default::default();
    for b in bars {
        if !(b.c > 0.0) {
            continue;
        }
        let pick = |v: f64| if v > 0.0 { v } else { b.c };
        by_time.insert(b.t, Bar { t: b.t, o: pick(b.o), h: pick(b.h), l: pick(b.l), c: b.c });
    }
    by_time.into_values().collect()
}

/// The small seeded generator the Node demo used, so charts look the same.
fn seeded(seed_text: &str) -> impl FnMut() -> f64 {
    let mut h: u32 = 1779033703;
    for ch in seed_text.encode_utf16() {
        h = (h ^ ch as u32).wrapping_mul(2654435761);
    }
    let mut seed = h;
    move || {
        seed = seed.wrapping_add(0x6d2b79f5);
        let mut t = seed;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    }
}

/// Made-up history ending at `last_price`, for demo mode. Walks backwards
/// from the last price so the chart joins the live one.
pub fn demo_bars(symbol: &str, range_id: &str, last_price: f64, now: i64) -> Vec<Bar> {
    let Some(r) = range(range_id) else { return Vec::new() };
    let step = r.span as f64 / r.bars as f64;
    let mut random = seeded(&format!("{symbol}|{range_id}"));
    let volatility = (0.0025 * (step / (5 * MINUTE) as f64).sqrt()).min(0.05);
    let drift = (random() - 0.45) * volatility * 0.3;
    let mut bars = Vec::with_capacity(r.bars);
    let mut close = last_price;
    for i in 0..r.bars {
        let open = close / (1.0 + drift + (random() - 0.5) * volatility * 2.0);
        let high = open.max(close) * (1.0 + random() * volatility * 0.6);
        let low = open.min(close) * (1.0 - random() * volatility * 0.6);
        bars.push(Bar { t: now - (i as f64 * step) as i64, o: open, h: high, l: low, c: close });
        close = open;
    }
    bars.reverse();
    bars
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bar_times() {
        assert_eq!(parse_ibkr_time("1798032600"), Some(1_798_032_600_000));
        assert_eq!(parse_ibkr_time("20261221"), utc_ms(2026, 12, 21, 12));
        assert_eq!(parse_ibkr_time("finished"), None);
    }

    #[test]
    fn cleans_bars() {
        let b = |t, c| Bar { t, o: 0.0, h: 0.0, l: 0.0, c };
        let out = clean_bars(&[b(3, 1.0), b(1, 2.0), b(2, 0.0), b(1, 3.0)]);
        assert_eq!(out.iter().map(|x| (x.t, x.c)).collect::<Vec<_>>(), vec![(1, 3.0), (3, 1.0)]);
        assert_eq!(out[0].o, 3.0);
    }

    #[test]
    fn demo_bars_end_at_the_price_and_repeat() {
        let a = demo_bars("AAPL", "1M", 230.0, 1_000_000_000_000);
        let b = demo_bars("AAPL", "1M", 230.0, 1_000_000_000_000);
        assert_eq!(a.len(), 150);
        assert_eq!(a.last().unwrap().c, 230.0);
        assert_eq!(a, b);
        assert!(a.windows(2).all(|w| w[0].t < w[1].t));
        assert!(a.iter().all(|x| x.h >= x.c.max(x.o) && x.l <= x.c.min(x.o)));
    }
}
