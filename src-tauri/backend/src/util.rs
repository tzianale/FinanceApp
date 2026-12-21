//! Small helpers the Node backend got from JavaScript: number formatting
//! (en-US), times, rounding and JSON lookups.

use chrono::{Datelike, Local, TimeZone, Utc};
use serde_json::Value;

/// Milliseconds since the epoch.
pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub const MINUTE: i64 = 60_000;
pub const HOUR: i64 = 60 * MINUTE;
pub const DAY: i64 = 24 * HOUR;

/// Rounds to `digits` decimals, like `Math.round(v * 10 ** d) / 10 ** d`.
pub fn round_to(v: f64, digits: i32) -> f64 {
    let f = 10f64.powi(digits);
    js_round(v * f) / f
}

/// `Math.round`: halves go up (towards +∞), unlike `f64::round`.
pub fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

pub fn round2(v: f64) -> f64 {
    round_to(v, 2)
}

/// Some finite number, rounded; None stays None.
pub fn round_opt(v: Option<f64>, digits: i32) -> Option<f64> {
    v.filter(|x| x.is_finite()).map(|x| round_to(x, digits))
}

/// `v.toFixed(d)`.
pub fn to_fixed(v: f64, d: usize) -> String {
    format!("{:.*}", d, if v == 0.0 { 0.0 } else { v })
}

/// `v.toLocaleString("en-US", { minimumFractionDigits, maximumFractionDigits })`.
pub fn fmt_grouped(v: f64, min_frac: usize, max_frac: usize) -> String {
    if !v.is_finite() {
        return if v.is_nan() { "NaN".into() } else if v > 0.0 { "∞".into() } else { "-∞".into() };
    }
    let fixed = format!("{:.*}", max_frac, v.abs());
    let (int, frac) = match fixed.split_once('.') {
        Some((i, f)) => (i.to_string(), f.trim_end_matches('0').to_string()),
        None => (fixed.clone(), String::new()),
    };
    let mut frac = frac;
    while frac.len() < min_frac {
        frac.push('0');
    }
    let mut grouped = String::new();
    for (i, ch) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    let negative = v < 0.0 && (int.chars().any(|c| c != '0') || !frac.chars().all(|c| c == '0'));
    let mut out = if negative { format!("-{grouped}") } else { grouped };
    if !frac.is_empty() {
        out.push('.');
        out.push_str(&frac);
    }
    out
}

/// A number as JavaScript's `String(v)` writes it (integers without ".0").
pub fn js_num(v: f64) -> String {
    if v == v.trunc() && v.abs() < 1e21 {
        format!("{}", v as i128)
    } else {
        format!("{v}")
    }
}

/// `new Date(ms).toISOString()`.
pub fn iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

/// Local calendar day, "YYYY-MM-DD".
pub fn local_day(ms: i64) -> String {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|d| format!("{:04}-{:02}-{:02}", d.year(), d.month(), d.day()))
        .unwrap_or_default()
}

/// "HH:MM" in UTC.
pub fn hhmm_utc(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms).single().map(|d| d.format("%H:%M").to_string()).unwrap_or_default()
}

/// Local time from parts (month 1-12), like `new Date(y, mo - 1, d, h, mi, s).getTime()`.
pub fn local_ms(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32) -> Option<i64> {
    Local.with_ymd_and_hms(y, mo, d, h, mi, s).earliest().map(|t| t.timestamp_millis())
}

/// `Date.UTC(y, mo - 1, d, h)`.
pub fn utc_ms(y: i32, mo: u32, d: u32, h: u32) -> Option<i64> {
    Utc.with_ymd_and_hms(y, mo, d, h, 0, 0).single().map(|t| t.timestamp_millis())
}

/// A JSON number as f64, when it is one and finite.
pub fn num(v: &Value) -> Option<f64> {
    v.as_f64().filter(|x| x.is_finite())
}

/// JavaScript's `Number(v)`: numbers, numeric strings, booleans; None for NaN.
pub fn to_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok().filter(|x| x.is_finite())
            }
        }
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

/// `String(v ?? "")`.
pub fn to_text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.as_f64().map(js_num).unwrap_or_default(),
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

/// f64 → JSON, with NaN and infinities as null.
pub fn jnum(v: f64) -> Value {
    serde_json::Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null)
}

pub fn jopt(v: Option<f64>) -> Value {
    v.map(jnum).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_like_en_us() {
        assert_eq!(fmt_grouped(1234567.891, 2, 2), "1,234,567.89");
        assert_eq!(fmt_grouped(5.0, 2, 4), "5.00");
        assert_eq!(fmt_grouped(5.12345, 2, 4), "5.1235");
        assert_eq!(fmt_grouped(-1500.0, 0, 0), "-1,500");
        assert_eq!(fmt_grouped(999.5, 0, 0), "1,000");
        assert_eq!(js_num(5.0), "5");
        assert_eq!(js_num(0.25), "0.25");
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(round_to(1.005, 2), 1.0); // like JS: 1.005 * 100 is 100.49999…
    }

    #[test]
    fn number_like_js() {
        assert_eq!(to_number(&Value::String(" 12 ".into())), Some(12.0));
        assert_eq!(to_number(&Value::String("".into())), Some(0.0));
        assert_eq!(to_number(&Value::String("x".into())), None);
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
    }
}
