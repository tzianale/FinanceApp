//! End-of-day summary: when to send it (after the last market you follow has
//! closed) and what it says. Also each market's regular open and close.

use crate::portfolio::Account;
use crate::sessions::Hours;
use crate::tz::{parts_in, zoned_to_utc};
use crate::util::{fmt_grouped, local_day, to_fixed};
use std::collections::HashMap;

/// Regular close per market, in the exchange's time zone, and the regular open.
const MARKETS: &[(&str, &str, (u32, u32), (u32, u32))] = &[
    ("US", "America/New_York", (16, 0), (9, 30)),
    ("SIX", "Europe/Zurich", (17, 30), (9, 0)),
    ("LSE", "Europe/London", (16, 30), (8, 0)),
    ("XETRA", "Europe/Berlin", (17, 30), (9, 0)),
    ("AMS", "Europe/Amsterdam", (17, 30), (9, 0)),
    ("PAR", "Europe/Paris", (17, 30), (9, 0)),
    ("MIL", "Europe/Rome", (17, 30), (9, 0)),
    ("TSE", "Asia/Tokyo", (15, 30), (9, 0)),
    ("HKEX", "Asia/Hong_Kong", (16, 0), (9, 30)),
    ("ASX", "Australia/Sydney", (16, 0), (10, 0)),
    ("TSX", "America/Toronto", (16, 0), (9, 30)),
];

fn spec(key: &str) -> Option<&'static (&'static str, &'static str, (u32, u32), (u32, u32))> {
    MARKETS.iter().find(|m| m.0 == key)
}

pub fn market_of_symbol(symbol: &str) -> String {
    symbol.split_once(':').map(|(m, _)| m.to_string()).unwrap_or_else(|| "US".into())
}

pub fn market_of_currency(currency: &str) -> Option<&'static str> {
    Some(match currency {
        "USD" => "US",
        "CHF" => "SIX",
        "GBP" => "LSE",
        "EUR" => "XETRA",
        "JPY" => "TSE",
        "HKD" => "HKEX",
        "AUD" => "ASX",
        "CAD" => "TSX",
        _ => return None,
    })
}

/// When a market closes on the exchange's current day, or None if it doesn't
/// trade that day. IBKR's sessions win (holidays, early closes); otherwise
/// the regular close on weekdays.
pub fn close_time(key: &str, now: i64, hours: Option<&Hours>) -> Option<i64> {
    let (_, zone, (h, mi), _) = spec(key)?;
    let today = parts_in(zone, now)?;
    if let Some(hours) = hours {
        if hours.sessions.last().is_some_and(|s| s.end > now - 86_400_000) {
            if hours.closed_days.contains(&today.day) {
                return None;
            }
            let ends = hours.sessions.iter().map(|s| s.end).filter(|end| parts_in(zone, *end).is_some_and(|p| p.day == today.day));
            if let Some(max) = ends.max() {
                return Some(max);
            }
        }
    }
    if today.weekend {
        return None;
    }
    zoned_to_utc(today.y, today.m, today.d, *h, *mi, 0, zone)
}

/// When a market opens on the exchange's current day, or None at weekends.
pub fn open_time(key: &str, now: i64) -> Option<i64> {
    let (_, zone, _, (h, mi)) = spec(key)?;
    let today = parts_in(zone, now)?;
    if today.weekend {
        return None;
    }
    zoned_to_utc(today.y, today.m, today.d, *h, *mi, 0, zone)
}

/// True once every followed market that trades today has closed (plus a few
/// minutes for closing prices), on a day the summary hasn't been sent yet.
pub fn summary_due(now: i64, keys: &[String], hours: &HashMap<String, Hours>, last_sent_day: Option<&str>, grace_ms: i64) -> bool {
    let today = local_day(now);
    if last_sent_day == Some(today.as_str()) {
        return false;
    }
    let mut unique: Vec<&String> = Vec::new();
    for k in keys {
        if !unique.contains(&k) {
            unique.push(k);
        }
    }
    let closes: Vec<i64> = unique.iter().filter_map(|k| close_time(k, now, hours.get(*k))).collect();
    // Only markets whose close falls on today's local date count; Tokyo closing
    // in the early morning shouldn't trigger before Zurich and New York.
    let todays: Vec<i64> = closes.into_iter().filter(|t| local_day(*t) == today).collect();
    match todays.iter().max() {
        Some(last) => now >= last + grace_ms,
        None => false,
    }
}

fn pct(v: f64) -> String {
    format!("{}{}%", if v >= 0.0 { "+" } else { "" }, to_fixed(v, 2))
}

fn money(v: f64) -> String {
    format!("{}{}", if v >= 0.0 { "+" } else { "" }, fmt_grouped(v, 2, 2))
}

/// A notification's text.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Notice {
    pub title: String,
    pub body: String,
}

/// The summary for the day; None when there's nothing to say.
/// `stocks`: (symbol, day change).
pub fn build_summary(stocks: &[(String, Option<f64>)], accounts: &[Account]) -> Option<Notice> {
    let mut lines = Vec::new();
    let mut title = None;
    if let Some(a) = accounts.iter().find(|a| a.daily_pnl.is_some_and(f64::is_finite) && a.net_liquidation.is_some_and(f64::is_finite)) {
        let (daily, net) = (a.daily_pnl.unwrap(), a.net_liquidation.unwrap());
        let start = net - daily;
        let share = (start != 0.0).then(|| daily / start * 100.0);
        title = Some(format!("Portfolio {} today", share.map(pct).unwrap_or_default()).replace("  ", " "));
        lines.push(format!("{} {}", money(daily), a.currency.clone().unwrap_or_default()).trim().to_string());
    }
    let mut moved: Vec<(&String, f64)> = stocks.iter().filter_map(|(s, c)| c.filter(|c| c.is_finite()).map(|c| (s, c))).collect();
    moved.sort_by(|a, b| b.1.total_cmp(&a.1));
    if let (Some(best), Some(worst)) = (moved.first(), moved.last()) {
        title.get_or_insert_with(|| format!("Watchlist: {} {} led today", best.0, pct(best.1)));
        lines.push(if moved.len() > 1 {
            format!("Best {} {} · Worst {} {}", best.0, pct(best.1), worst.0, pct(worst.1))
        } else {
            format!("{} {}", best.0, pct(best.1))
        });
    }
    title.map(|title| Notice { title, body: lines.join("\n") })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::Session;

    fn at(iso: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(iso).unwrap().timestamp_millis()
    }

    #[test]
    fn regular_closes() {
        assert_eq!(close_time("SIX", at("2026-07-15T10:00:00Z"), None), Some(at("2026-07-15T15:30:00Z")));
        assert_eq!(close_time("US", at("2026-01-14T15:00:00Z"), None), Some(at("2026-01-14T21:00:00Z")));
        assert_eq!(close_time("US", at("2026-07-18T15:00:00Z"), None), None);
        assert_eq!(open_time("US", at("2026-01-14T15:00:00Z")), Some(at("2026-01-14T14:30:00Z")));
    }

    #[test]
    fn ibkr_hours_early_close_and_holidays() {
        let hours = Hours { zone: "US/Eastern".into(), sessions: vec![Session { start: at("2026-12-24T14:30:00Z"), end: at("2026-12-24T18:00:00Z") }], closed_days: vec!["2026-12-25".into()] };
        assert_eq!(close_time("US", at("2026-12-24T15:00:00Z"), Some(&hours)), Some(at("2026-12-24T18:00:00Z")));
        assert_eq!(close_time("US", at("2026-12-25T15:00:00Z"), Some(&hours)), None);
    }

    #[test]
    fn due_after_the_last_close_once_a_day() {
        let keys = vec!["SIX".to_string(), "US".to_string()];
        let none = HashMap::new();
        let grace = 5 * 60_000;
        assert!(!summary_due(at("2026-07-15T16:00:00Z"), &keys, &none, None, grace));
        assert!(summary_due(at("2026-07-15T20:06:00Z"), &keys, &none, None, grace));
        let sent = local_day(at("2026-07-15T20:06:00Z"));
        assert!(!summary_due(at("2026-07-15T20:30:00Z"), &keys, &none, Some(&sent), grace));
        assert!(!summary_due(at("2026-07-18T20:30:00Z"), &keys, &none, None, grace));
    }

    #[test]
    fn summary_text() {
        let accounts = [Account { id: "x".into(), currency: Some("USD".into()), net_liquidation: Some(50_000.0), daily_pnl: Some(-250.0), ..Default::default() }];
        let stocks = vec![("AAPL".to_string(), Some(1.2)), ("MSFT".to_string(), Some(-2.0)), ("X".to_string(), None)];
        let s = build_summary(&stocks, &accounts).unwrap();
        assert_eq!(s.title, "Portfolio -0.50% today");
        assert_eq!(s.body, "-250.00 USD\nBest AAPL +1.20% · Worst MSFT -2.00%");
        assert_eq!(build_summary(&[], &[]), None);
    }
}
