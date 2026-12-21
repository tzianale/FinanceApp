//! The account's value over time. IBKR's API has no history of account
//! value, so the app keeps its own: one entry per day, the last value seen.

use crate::portfolio::Account;
use chrono::{Datelike, NaiveDate, TimeZone, Utc, Weekday};
use serde::{Deserialize, Serialize};

const MAX_DAYS: usize = 5 * 366;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub day: String,
    pub value: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Log {
    pub currency: Option<String>,
    pub entries: Vec<Entry>,
}

/// Adds or replaces today's entry; oldest first.
pub fn record_value(log: &[Entry], day: &str, value: f64) -> Vec<Entry> {
    if !value.is_finite() {
        return log.to_vec();
    }
    let mut next: Vec<Entry> = log.iter().filter(|e| e.day != day).cloned().collect();
    next.push(Entry { day: day.to_string(), value });
    next.sort_by(|a, b| a.day.cmp(&b.day));
    let skip = next.len().saturating_sub(MAX_DAYS);
    next.split_off(skip)
}

/// Total account value in one currency, or None if the base currencies differ.
pub fn total_account_value(accounts: &[Account]) -> Option<(String, f64)> {
    let known: Vec<&Account> = accounts.iter().filter(|a| a.net_liquidation.is_some_and(f64::is_finite)).collect();
    let first = known.first()?;
    if known.iter().any(|a| a.currency != first.currency) {
        return None;
    }
    Some((first.currency.clone().unwrap_or_default(), known.iter().map(|a| a.net_liquidation.unwrap()).sum()))
}

/// Noon UTC of a "YYYY-MM-DD" day.
pub fn noon(day: &str) -> Option<i64> {
    let d = NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    Utc.with_ymd_and_hms(d.year(), d.month(), d.day(), 12, 0, 0).single().map(|t| t.timestamp_millis())
}

/// A made-up year for the demo: a seeded random walk on weekdays ending at today's value.
pub fn demo_account_log(value: f64, today: &str, days: i64) -> Vec<Entry> {
    let mut seed: i64 = 7;
    let mut rand = || {
        seed = (seed * 16807) % 2147483647;
        seed as f64 / 2147483647.0
    };
    let Some(end) = noon(today) else { return Vec::new() };
    let mut entries = Vec::new();
    let mut v = value;
    for i in 0..=days {
        let t = Utc.timestamp_millis_opt(end - i * 86_400_000).single().unwrap();
        if matches!(t.weekday(), Weekday::Sat | Weekday::Sun) {
            continue;
        }
        entries.push(Entry { day: t.format("%Y-%m-%d").to_string(), value: v });
        v /= 1.0 + (rand() - 0.47) * 0.024;
    }
    entries.reverse();
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_entry_per_day() {
        let log = record_value(&[], "2026-12-20", 100.0);
        let log = record_value(&log, "2026-12-21", 101.0);
        let log = record_value(&log, "2026-12-21", 102.0);
        assert_eq!(log, vec![Entry { day: "2026-12-20".into(), value: 100.0 }, Entry { day: "2026-12-21".into(), value: 102.0 }]);
        assert_eq!(record_value(&log, "2026-12-22", f64::NAN), log);
    }

    #[test]
    fn totals_need_one_currency() {
        let a = |c: &str, v| Account { id: "x".into(), currency: Some(c.into()), net_liquidation: Some(v), ..Default::default() };
        assert_eq!(total_account_value(&[a("USD", 1.0), a("USD", 2.0)]), Some(("USD".into(), 3.0)));
        assert_eq!(total_account_value(&[a("USD", 1.0), a("CHF", 2.0)]), None);
        assert_eq!(total_account_value(&[]), None);
    }

    #[test]
    fn demo_log_ends_today_on_weekdays() {
        let log = demo_account_log(1000.0, "2026-12-21", 365);
        assert_eq!(log.last().unwrap(), &Entry { day: "2026-12-21".into(), value: 1000.0 });
        assert!(log.len() > 250 && log.len() < 265);
    }
}
