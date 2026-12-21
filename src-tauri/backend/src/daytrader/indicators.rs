//! Intraday bars and the indicators a day trader looks at. Pure functions,
//! so a brain sees the same numbers in tests, live, and in a backtest.

use crate::util::round_to;
use serde_json::{json, Value};

#[derive(Clone, Debug, PartialEq)]
pub struct Bar {
    pub time: i64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

/// Builds N-minute bars from price ticks; seed it with history first.
pub struct BarBuilder {
    ms: i64,
    keep: usize,
    pub bars: Vec<Bar>,
}

impl BarBuilder {
    pub fn new(minutes: i64) -> Self {
        BarBuilder { ms: minutes * 60_000, keep: 200, bars: Vec::new() }
    }

    pub fn seed(&mut self, bars: Vec<Bar>) {
        let bars: Vec<Bar> = bars.into_iter().filter(|b| b.close.is_finite()).collect();
        self.bars = bars[bars.len().saturating_sub(self.keep)..].to_vec();
    }

    /// A trade or quote at `time`; volume is the size since the last tick, if known.
    pub fn tick(&mut self, time: i64, price: f64, volume: f64) {
        if !(price > 0.0) {
            return;
        }
        let start = time.div_euclid(self.ms) * self.ms;
        match self.bars.last_mut() {
            Some(last) if last.time == start => {
                last.high = last.high.max(price);
                last.low = last.low.min(price);
                last.close = price;
                last.volume += volume;
            }
            Some(last) if start < last.time => {}
            _ => {
                self.bars.push(Bar { time: start, open: price, high: price, low: price, close: price, volume });
                if self.bars.len() > self.keep {
                    self.bars.remove(0);
                }
            }
        }
    }
}

pub fn ema(values: &[f64], n: usize) -> Option<f64> {
    if values.len() < n {
        return None;
    }
    let k = 2.0 / (n as f64 + 1.0);
    let mut e = values[..n].iter().sum::<f64>() / n as f64;
    for v in &values[n..] {
        e = v * k + e * (1.0 - k);
    }
    Some(e)
}

/// Wilder's RSI.
pub fn rsi(values: &[f64], n: usize) -> Option<f64> {
    if values.len() <= n {
        return None;
    }
    let (mut gain, mut loss) = (0.0, 0.0);
    for i in 1..=n {
        let d = values[i] - values[i - 1];
        if d > 0.0 {
            gain += d;
        } else {
            loss -= d;
        }
    }
    gain /= n as f64;
    loss /= n as f64;
    for i in n + 1..values.len() {
        let d = values[i] - values[i - 1];
        gain = (gain * (n as f64 - 1.0) + d.max(0.0)) / n as f64;
        loss = (loss * (n as f64 - 1.0) + (-d).max(0.0)) / n as f64;
    }
    if loss == 0.0 {
        return Some(if gain == 0.0 { 50.0 } else { 100.0 });
    }
    Some(100.0 - 100.0 / (1.0 + gain / loss))
}

/// Average true range.
pub fn atr(bars: &[Bar], n: usize) -> Option<f64> {
    if bars.len() <= n {
        return None;
    }
    let tr: Vec<f64> = bars.windows(2).map(|w| (w[1].high - w[1].low).max((w[1].high - w[0].close).abs()).max((w[1].low - w[0].close).abs())).collect();
    Some(tr[tr.len() - n..].iter().sum::<f64>() / n as f64)
}

/// Volume-weighted average price; the mean typical price when volume is unknown.
pub fn vwap(bars: &[Bar]) -> Option<f64> {
    if bars.is_empty() {
        return None;
    }
    let vol: f64 = bars.iter().map(|b| b.volume).sum();
    let tp = |b: &Bar| (b.high + b.low + b.close) / 3.0;
    Some(if vol > 0.0 { bars.iter().map(|b| tp(b) * b.volume).sum::<f64>() / vol } else { bars.iter().map(tp).sum::<f64>() / bars.len() as f64 })
}

fn r(v: Option<f64>, digits: i32) -> Value {
    match v.filter(|x| x.is_finite()) {
        Some(x) => json!(round_to(x, digits)),
        None => Value::Null,
    }
}

/// What a brain sees about one stock's day; only bars from `day_start`
/// count toward VWAP, high and low.
pub fn indicators(bars: &[Bar], day_start: i64) -> Value {
    let today: Vec<Bar> = bars.iter().filter(|b| b.time >= day_start).cloned().collect();
    let closes: Vec<f64> = bars.iter().map(|b| b.close).collect();
    let last = closes.last().copied();
    let day: Vec<Bar> = if today.is_empty() { bars.last().cloned().into_iter().collect() } else { today };
    let open = day.first().map(|b| b.open);
    let (e9, e21) = (ema(&closes, 9), ema(&closes, 21));
    let v = vwap(&day);
    let trend = match (e9, e21) {
        (Some(a), Some(b)) if a > b * 1.0005 => "up",
        (Some(a), Some(b)) if a < b * 0.9995 => "down",
        (Some(_), Some(_)) => "flat",
        _ => "unknown",
    };
    json!({
        "last": r(last, 4),
        "dayOpen": r(open, 4),
        "dayHigh": r(day.iter().map(|b| b.high).reduce(f64::max), 4),
        "dayLow": r(day.iter().map(|b| b.low).reduce(f64::min), 4),
        "changeFromOpenPct": match (open, last) { (Some(o), Some(l)) if o != 0.0 => r(Some((l - o) / o * 100.0), 2), _ => Value::Null },
        "vwap": r(v, 4),
        "aboveVwap": match (last, v) { (Some(l), Some(v)) => json!(l > v), _ => Value::Null },
        "ema9": r(e9, 4),
        "ema21": r(e21, 4),
        "trend": trend,
        "rsi14": r(rsi(&closes, 14), 1),
        "atr14": r(atr(bars, 14), 4),
        "bars": bars.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn bar(time: i64, open: f64, high: f64, low: f64, close: f64) -> Bar {
        Bar { time, open, high, low, close, volume: 10.0 }
    }

    #[test]
    fn bars_from_ticks_and_indicators() {
        let mut b = BarBuilder::new(5);
        let t0 = 1_797_865_200_000; // 2026-12-21 15:00 UTC
        b.tick(t0, 100.0, 0.0);
        b.tick(t0 + 60_000, 101.0, 0.0);
        b.tick(t0 + 120_000, 99.5, 0.0);
        b.tick(t0 + 300_000, 102.0, 0.0);
        b.tick(t0 - 60_000, 50.0, 0.0); // late tick for an earlier bar is ignored
        assert_eq!(b.bars.iter().map(|x| [x.open, x.high, x.low, x.close]).collect::<Vec<_>>(), [[100.0, 101.0, 99.5, 99.5], [102.0; 4]]);
        assert_eq!(ema(&[1.0, 2.0, 3.0], 5), None);
        assert_eq!(ema(&[2.0; 5], 3), Some(2.0));
        assert_eq!(rsi(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0], 3), Some(100.0));
        let two = [Bar { time: 0, open: 0.0, high: 11.0, low: 9.0, close: 10.0, volume: 1.0 }, Bar { time: 0, open: 0.0, high: 21.0, low: 19.0, close: 20.0, volume: 3.0 }];
        assert_eq!(vwap(&two), Some(17.5));
        let rising: Vec<Bar> = (0..30).map(|i| bar(t0 + i * 300_000, 100.0 + i as f64, 101.0 + i as f64, 99.0 + i as f64, 100.5 + i as f64)).collect();
        let ind = indicators(&rising, t0);
        assert_eq!(ind["trend"], "up");
        assert_eq!(ind["aboveVwap"], true);
        assert_eq!(ind["dayOpen"], 100.0);
        assert_eq!(indicators(&[], 0)["dayHigh"], Value::Null);
    }
}
