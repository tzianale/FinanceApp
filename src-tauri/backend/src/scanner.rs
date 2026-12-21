//! Market scanner for the Discover page: which lists and markets it offers,
//! and how IBKR's answers become app symbols. Free of the TWS connection.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::LazyLock;

/// The lists, by the name the app uses, with IBKR's scan code.
pub const SCANS: &[(&str, &str, &str)] = &[
    ("gainers", "TOP_PERC_GAIN", "Top gainers"),
    ("losers", "TOP_PERC_LOSE", "Top losers"),
    ("active", "MOST_ACTIVE", "Most active"),
];

pub fn scan_code(kind: &str) -> Option<&'static str> {
    SCANS.iter().find(|s| s.0 == kind).map(|s| s.1)
}

pub struct DiscoverMarket {
    pub key: &'static str,
    pub code: &'static str,
    pub pattern: &'static str,
    pub prefix: &'static str,
}

/// Markets, with IBKR's usual location code and a pattern to find the right
/// code in TWS's scanner parameters if the usual one isn't offered.
pub const DISCOVER_MARKETS: &[DiscoverMarket] = &[
    DiscoverMarket { key: "US", code: "STK.US.MAJOR", pattern: r"(?i)^US Stocks$|NYSE.*NASDAQ|US Major", prefix: "US" },
    DiscoverMarket { key: "SIX", code: "STK.EU.EBS", pattern: r"(?i)swiss|SIX", prefix: "EU" },
    DiscoverMarket { key: "LSE", code: "STK.EU.LSE", pattern: r"(?i)london", prefix: "EU" },
    DiscoverMarket { key: "XETRA", code: "STK.EU.IBIS", pattern: r"(?i)xetra", prefix: "EU" },
    DiscoverMarket { key: "TSE", code: "STK.HK.TSE_JPN", pattern: r"(?i)tokyo|japan", prefix: "HK" },
];

pub fn is_market(key: &str) -> bool {
    DISCOVER_MARKETS.iter().any(|m| m.key == key)
}

#[derive(Debug, Clone, PartialEq)]
pub struct Location {
    pub name: String,
    pub code: String,
}

static LOCATION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<displayName>([^<]*)</displayName>\s*<locationCode>([^<]*)</locationCode>").unwrap());

/// All stock location codes in TWS's scanner parameters XML, with display names.
pub fn locations_from_xml(xml: &str) -> Vec<Location> {
    LOCATION
        .captures_iter(xml)
        .filter(|c| c[2].starts_with("STK."))
        .map(|c| Location { name: c[1].trim().to_string(), code: c[2].trim().to_string() })
        .collect()
}

/// Location code per market: the usual code when TWS offers it, otherwise the
/// first stock location whose name matches. Without parameters, the usual code.
pub fn pick_location_codes(locations: &[Location]) -> BTreeMap<&'static str, String> {
    let mut codes = BTreeMap::new();
    for m in DISCOVER_MARKETS {
        if locations.is_empty() || locations.iter().any(|l| l.code == m.code) {
            codes.insert(m.key, m.code.to_string());
            continue;
        }
        let re = Regex::new(m.pattern).unwrap();
        let hit = locations.iter().find(|l| l.code.starts_with(&format!("STK.{}", m.prefix)) && re.is_match(&l.name));
        codes.insert(m.key, hit.map(|l| l.code.clone()).unwrap_or_else(|| m.code.to_string()));
    }
    codes
}

/// App symbol for a scanner result: the scan was per market, so the market is known.
pub fn scan_symbol(market_key: &str, ibkr_symbol: &str) -> Option<String> {
    let ticker = ibkr_symbol.split_whitespace().collect::<Vec<_>>().join(".");
    if ticker.is_empty() {
        return None;
    }
    Some(if market_key == "US" { ticker } else { format!("{market_key}:{ticker}") })
}

/// Percent change from the previous close.
pub fn change_pct(last: Option<f64>, close: Option<f64>) -> Option<f64> {
    let (l, c) = (last?, close?);
    (l.is_finite() && c.is_finite() && c > 0.0).then(|| (l - c) / c * 100.0)
}

/// One row of a scan, as the Discover page shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanRow {
    pub rank: u32,
    pub symbol: Option<String>,
    pub name: Option<String>,
    pub currency: String,
    pub price: Option<f64>,
    pub change: Option<f64>,
    pub delayed: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_locations() {
        let xml = "<LocationTree><Location><displayName>US Stocks</displayName>\n<locationCode>STK.US</locationCode></Location>\
                   <Location><displayName>SIX Swiss Exchange</displayName><locationCode>STK.EU.SIX</locationCode></Location>\
                   <Location><displayName>Futures</displayName><locationCode>FUT.US</locationCode></Location></LocationTree>";
        let locs = locations_from_xml(xml);
        assert_eq!(locs.len(), 2);
        let codes = pick_location_codes(&locs);
        assert_eq!(codes["SIX"], "STK.EU.SIX");
        assert_eq!(codes["US"], "STK.US");
        assert_eq!(pick_location_codes(&[])["TSE"], "STK.HK.TSE_JPN");
    }

    #[test]
    fn symbols_and_changes() {
        assert_eq!(scan_symbol("US", "BRK B").as_deref(), Some("BRK.B"));
        assert_eq!(scan_symbol("SIX", "NESN").as_deref(), Some("SIX:NESN"));
        assert_eq!(scan_symbol("US", " "), None);
        assert_eq!(change_pct(Some(110.0), Some(100.0)), Some(10.0));
        assert_eq!(change_pct(Some(1.0), Some(0.0)), None);
    }
}
