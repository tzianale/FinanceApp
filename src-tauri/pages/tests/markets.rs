//! renderer/markets.js: which markets are open.
mod common;
use common::{json, page};

fn markets() -> boa_engine::Context {
    page(&["markets.js"], r#"
        var nyse = MARKETS.find((m) => m.zone === "America/New_York");
        var six = MARKETS.find((m) => m.zone === "Europe/Zurich");
        var at = (iso) => new Date(iso);
    "#)
}

#[test]
fn nyse_hours_follow_us_daylight_saving_time() {
    let mut c = markets();
    // 13:45 UTC is 09:45 in New York in July (EDT) but 08:45 in January (EST).
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-07-15T13:45:00Z")).isOpen"#), "true");
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-01-14T13:45:00Z")).isOpen"#), "false");
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-01-14T20:59:00Z")).isOpen"#), "true");
}

#[test]
fn six_uses_zurich_time() {
    let mut c = markets();
    assert_eq!(json(&mut c, r#"marketState(six, at("2026-07-15T07:30:00Z")).isOpen"#), "true"); // 09:30 CEST
    assert_eq!(json(&mut c, r#"marketState(six, at("2026-01-14T07:30:00Z")).isOpen"#), "false"); // 08:30 CET
}

#[test]
fn markets_are_closed_at_weekends() {
    let mut c = markets();
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-07-18T15:00:00Z")).isOpen"#), "false"); // Saturday
}

#[test]
fn ibkr_sessions_win_over_regular_hours() {
    let mut c = markets();
    c.eval(boa_engine::Source::from_bytes(r#"
        var live = {
          sessions: [
            { start: Date.UTC(2026, 11, 24, 14, 30), end: Date.UTC(2026, 11, 24, 18, 0) },
            { start: Date.UTC(2026, 11, 28, 14, 30), end: Date.UTC(2026, 11, 28, 21, 0) },
          ],
          closedDays: ["2026-12-25"],
        };
    "#)).unwrap();
    // 14:00 New York on Christmas Eve: regular hours say open, IBKR says closed early.
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-12-24T19:00:00Z"), live).isOpen"#), "false");
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-12-24T19:00:00Z"), live).opensAt === Date.UTC(2026, 11, 28, 14, 30)"#), "true");
    let christmas = json(&mut c, r#"marketState(nyse, at("2026-12-25T16:00:00Z"), live)"#);
    assert!(christmas.contains(r#""isOpen":false"#) && christmas.contains(r#""holiday":true"#), "{christmas}");
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-12-24T15:00:00Z"), live).isOpen"#), "true");
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-12-24T15:00:00Z"), live).closesAt === Date.UTC(2026, 11, 24, 18, 0)"#), "true");
}

#[test]
fn stale_ibkr_sessions_fall_back_to_regular_hours() {
    let mut c = markets();
    assert_eq!(json(&mut c, r#"marketState(nyse, at("2026-07-15T13:45:00Z"), { sessions: [{ start: 0, end: 1000 }], closedDays: [] }).live"#), "false");
}
