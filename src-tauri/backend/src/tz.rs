//! Wall-clock time in a named time zone, converted to epoch milliseconds.

use chrono::{Datelike, Offset, TimeZone, Utc, Weekday};
use chrono_tz::Tz;

fn zone(name: &str) -> Option<Tz> {
    name.parse::<Tz>().ok()
}

/// Offset of `zone` from UTC at `utc` ms, in ms.
fn zone_offset(utc: i64, tz: Tz) -> Option<i64> {
    let t = Utc.timestamp_millis_opt(utc).single()?;
    Some(tz.offset_from_utc_datetime(&t.naive_utc()).fix().local_minus_utc() as i64 * 1000)
}

/// `zone` is an IANA name, including IBKR's older ones like "US/Eastern" or "Japan".
/// None for a zone chrono-tz doesn't know.
pub fn zoned_to_utc(y: i32, mo: u32, d: u32, h: u32, mi: u32, s: u32, zone_name: &str) -> Option<i64> {
    let tz = zone(zone_name)?;
    let guess = Utc.with_ymd_and_hms(y, mo, d, h, mi, s).single()?.timestamp_millis();
    let first = guess - zone_offset(guess, tz)?;
    // A second pass settles daylight saving edges.
    Some(guess - zone_offset(first, tz)?)
}

/// The calendar date and weekday of `ms` in a zone.
pub struct Parts {
    pub y: i32,
    pub m: u32,
    pub d: u32,
    pub weekend: bool,
    /// "YYYY-MM-DD"
    pub day: String,
}

pub fn parts_in(zone_name: &str, ms: i64) -> Option<Parts> {
    let tz = zone(zone_name)?;
    let t = tz.timestamp_millis_opt(ms).single()?;
    Some(Parts {
        y: t.year(),
        m: t.month(),
        d: t.day(),
        weekend: matches!(t.weekday(), Weekday::Sat | Weekday::Sun),
        day: format!("{:04}-{:02}-{:02}", t.year(), t.month(), t.day()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_wall_time() {
        // 9:30 in New York on a winter day is 14:30 UTC; in summer 13:30.
        assert_eq!(zoned_to_utc(2026, 12, 21, 9, 30, 0, "America/New_York"), Some(1_797_863_400_000));
        assert_eq!(zoned_to_utc(2026, 7, 1, 9, 30, 0, "US/Eastern"), Some(1_782_912_600_000));
        assert!(zoned_to_utc(2026, 1, 1, 0, 0, 0, "Japan").is_some());
        assert_eq!(zoned_to_utc(2026, 1, 1, 0, 0, 0, "Mars/Olympus"), None);
    }
}
