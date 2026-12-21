//! Trading sessions from IBKR's contract details, sent as text in the
//! exchange's time zone, either
//!   "20261221:0930-20261221:1600;20261222:0930-20261222:1600;20261225:CLOSED"
//! or the older "20261221:0930-1600;20261225:CLOSED" (several sessions per
//! day separated by commas). Usually covers the next week.

use crate::tz::zoned_to_utc;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Session {
    pub start: i64,
    pub end: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hours {
    pub zone: String,
    pub sessions: Vec<Session>,
    /// "YYYY-MM-DD" in the exchange's time zone.
    pub closed_days: Vec<String>,
}

fn is_day(s: &str) -> bool {
    s.len() == 8 && s.bytes().all(|b| b.is_ascii_digit())
}

fn at(date: &str, time: &str, zone: &str) -> Result<Option<i64>, ()> {
    if !is_day(date) || time.len() != 4 || !time.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(None);
    }
    let n = |s: &str| s.parse::<u32>().unwrap_or(0);
    // An unknown zone fails the whole text, like the RangeError in Node.
    zoned_to_utc(date[0..4].parse().unwrap_or(0), n(&date[4..6]), n(&date[6..8]), n(&time[0..2]), n(&time[2..4]), 0, zone).map(Some).ok_or(())
}

/// None when the text or the zone can't be read.
pub fn parse_trading_hours(text: &str, zone: &str) -> Option<Hours> {
    if text.is_empty() || zone.is_empty() {
        return None;
    }
    let mut sessions = Vec::new();
    let mut closed_days = Vec::new();
    for part in text.split(';').map(str::trim).filter(|p| !p.is_empty()) {
        let Some((date, rest)) = part.split_once(':') else { continue };
        if !is_day(date) {
            continue;
        }
        if rest == "CLOSED" {
            closed_days.push(format!("{}-{}-{}", &date[0..4], &date[4..6], &date[6..8]));
            continue;
        }
        // New format: "0930-20261221:1600". Old: "0930-1600,1700-1800".
        for range in rest.split(',') {
            let mut ends = range.split('-');
            let (Some(from), Some(to)) = (ends.next(), ends.next()) else { continue };
            if from.is_empty() || to.is_empty() {
                continue;
            }
            let (end_date, end_time) = to.split_once(':').unwrap_or((date, to));
            let start = at(date, from, zone).ok()?;
            let end = at(end_date, end_time, zone).ok()?;
            if let (Some(start), Some(end)) = (start, end) {
                if end > start {
                    sessions.push(Session { start, end });
                }
            }
        }
    }
    sessions.sort_by_key(|s| s.start);
    Some(Hours { zone: zone.to_string(), sessions, closed_days })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_formats() {
        let h = parse_trading_hours("20261221:0930-20261221:1600;20261225:CLOSED", "US/Eastern").unwrap();
        assert_eq!(h.sessions, vec![Session { start: 1_797_863_400_000, end: 1_797_886_800_000 }]);
        assert_eq!(h.closed_days, vec!["2026-12-25"]);
        let old = parse_trading_hours("20261221:0930-1600,1700-1800", "America/New_York").unwrap();
        assert_eq!(old.sessions.len(), 2);
        assert_eq!(old.sessions[0], h.sessions[0]);
    }

    #[test]
    fn unknown_zone_or_empty_text() {
        assert_eq!(parse_trading_hours("20261221:0930-1600", "Nowhere/Land"), None);
        assert_eq!(parse_trading_hours("", "US/Eastern"), None);
    }
}
