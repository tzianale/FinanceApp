//! renderer/chartmath.js: chart axes.
mod common;
use common::{json, page};

#[test]
fn axis_ticks_are_round_numbers_inside_the_range() {
    let mut c = page(&["chartmath.js"], "");
    assert_eq!(json(&mut c, "[...niceTicks(227.3, 236.1, 5)]"), "[228,230,232,234,236]");
    assert_eq!(json(&mut c, "[...niceTicks(0.91, 1.04, 5)]"), "[0.95,1]"); // step rounds up to 0.05
    assert_eq!(json(&mut c, "[...niceTicks(5, 5)]"), "[5]");
}

#[test]
fn axis_labels_years_for_5y_months_with_the_year_in_january() {
    let mut c = page(&["chartmath.js"], "");
    assert_eq!(json(&mut c, r#"axisLabel(Date.UTC(2023, 5, 1, 12), "5Y")"#), r#""2023""#);
    assert_eq!(json(&mut c, r#"axisLabel(Date.UTC(2026, 0, 15, 12), "1Y")"#), r#""2026""#);
    assert_ne!(json(&mut c, r#"axisLabel(Date.UTC(2026, 7, 15, 12), "6M")"#), r#""2026""#);
}
