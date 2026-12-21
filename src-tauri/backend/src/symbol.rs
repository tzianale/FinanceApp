//! Symbols are typed as TICKER for US stocks, or MARKET:TICKER elsewhere, e.g. SIX:NESN.

use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;

pub static SYMBOL_PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([A-Z]{2,10}:)?[A-Z0-9][A-Z0-9.\-]{0,19}$").unwrap());
/// The narrower shape order proposals and option chains accept.
pub static ORDER_SYMBOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([A-Z]{2,5}:)?[A-Z0-9.]{1,12}$").unwrap());

pub fn normalize_symbol(input: &str) -> String {
    input.trim().to_uppercase().split_whitespace().collect()
}

pub struct Market {
    pub prefix: &'static str,
    pub primary_exch: &'static str,
    pub currency: &'static str,
    pub name: &'static str,
}

/// Markets outside the US, by the prefix used in symbols, with IBKR's exchange code.
pub const IBKR_MARKETS: &[Market] = &[
    Market { prefix: "SIX", primary_exch: "EBS", currency: "CHF", name: "SIX Swiss Exchange" },
    Market { prefix: "LSE", primary_exch: "LSE", currency: "GBP", name: "London Stock Exchange" },
    Market { prefix: "XETRA", primary_exch: "IBIS", currency: "EUR", name: "Xetra" },
    Market { prefix: "AMS", primary_exch: "AEB", currency: "EUR", name: "Euronext Amsterdam" },
    Market { prefix: "PAR", primary_exch: "SBF", currency: "EUR", name: "Euronext Paris" },
    Market { prefix: "MIL", primary_exch: "BVME", currency: "EUR", name: "Borsa Italiana" },
    Market { prefix: "TSE", primary_exch: "TSEJ", currency: "JPY", name: "Tokyo Stock Exchange" },
    Market { prefix: "HKEX", primary_exch: "SEHK", currency: "HKD", name: "Hong Kong Stock Exchange" },
    Market { prefix: "ASX", primary_exch: "ASX", currency: "AUD", name: "Australian Securities Exchange" },
    Market { prefix: "TSX", primary_exch: "TSE", currency: "CAD", name: "Toronto Stock Exchange" },
];

pub fn market(prefix: &str) -> Option<&'static Market> {
    IBKR_MARKETS.iter().find(|m| m.prefix == prefix)
}

/// US listing exchanges; their stocks are written without a prefix.
pub const US_EXCHANGES: &[&str] = &["NASDAQ", "NYSE", "ARCA", "AMEX", "BATS", "IEX"];

/// An IBKR stock contract.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StockContract {
    pub symbol: String,
    pub sec_type: &'static str,
    pub exchange: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_exch: Option<&'static str>,
    pub currency: &'static str,
}

/// IBKR writes share classes with a space ("BRK B"); symbols use a dot.
fn to_ticker(ibkr_symbol: &str) -> String {
    ibkr_symbol.split_whitespace().collect::<Vec<_>>().join(".")
}

fn from_ticker(ticker: &str) -> String {
    ticker.replacen('.', " ", 1)
}

/// Splits "SIX:NESN" into ("SIX", "NESN") and "AAPL" into ("US", "AAPL").
pub fn split(symbol: &str) -> (&str, &str) {
    match symbol.split_once(':') {
        Some((m, t)) => (m, t),
        None => ("US", symbol),
    }
}

/// The IBKR stock contract for a symbol, or None if the market is unknown.
pub fn to_ibkr_contract(symbol: &str) -> Option<StockContract> {
    let (market_key, ticker) = split(symbol);
    // "A:B:C" splits differently in JS; such symbols never pass SYMBOL_PATTERN.
    if market_key == "US" {
        return Some(StockContract { symbol: from_ticker(ticker), sec_type: "STK", exchange: "SMART", primary_exch: None, currency: "USD" });
    }
    let info = market(market_key)?;
    Some(StockContract {
        symbol: from_ticker(ticker),
        sec_type: "STK",
        exchange: "SMART",
        primary_exch: Some(info.primary_exch),
        currency: info.currency,
    })
}

/// The currency of a symbol's market (USD for US stocks and unknown markets).
pub fn currency_of(symbol: &str) -> &'static str {
    to_ibkr_contract(symbol).map(|c| c.currency).unwrap_or("USD")
}

/// The app's symbol for an IBKR stock, or None for markets the app doesn't cover.
pub fn from_ibkr_contract(symbol: &str, primary_exch: &str, currency: &str) -> Option<String> {
    if symbol.is_empty() {
        return None;
    }
    let exchange = primary_exch.to_uppercase();
    if currency == "USD" && US_EXCHANGES.contains(&exchange.as_str()) {
        return Some(to_ticker(symbol));
    }
    IBKR_MARKETS
        .iter()
        .find(|m| m.primary_exch == exchange && m.currency == currency)
        .map(|m| format!("{}:{}", m.prefix, to_ticker(symbol)))
}

// Legal forms and acronyms that stay in capitals.
const KEEP_UPPER: &[&str] = &[
    "SA", "AG", "NV", "SE", "PLC", "ASA", "AB", "ADR", "ETF", "REIT", "LP", "US", "USA", "UK", "II", "III", "IV", "SPA", "BV", "KGAA", "NA",
    "SPDR", "S&P", "AMD", "IBM", "ASML", "UBS", "BMW", "SAP", "HSBC",
];

static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[A-Z0-9&.']+").unwrap());

/// "APPLE INC" -> "Apple Inc", "NESTLE SA-REG" -> "Nestle SA-Reg". Mixed-case names are kept.
pub fn nice_company_name(name: &str) -> Option<String> {
    let text = name.trim();
    if text.is_empty() {
        return None;
    }
    if text != text.to_uppercase() {
        return Some(text.to_string());
    }
    Some(
        WORD.replace_all(text, |caps: &regex::Captures| {
            let word = &caps[0];
            let bare = word.replace('.', "");
            if KEEP_UPPER.contains(&bare.as_str()) || word.chars().any(|c| c.is_ascii_digit()) {
                word.to_string()
            } else {
                let mut chars = word.chars();
                let first = chars.next().unwrap();
                format!("{first}{}", chars.as_str().to_lowercase())
            }
        })
        .into_owned(),
    )
}

/// Readable market name for a symbol, e.g. "SIX Swiss Exchange".
pub fn market_name(symbol: &str, primary_exch: Option<&str>) -> String {
    if !symbol.contains(':') {
        return match primary_exch {
            Some(e) if US_EXCHANGES.contains(&e) => e.to_string(),
            _ => "US".into(),
        };
    }
    let prefix = symbol.split(':').next().unwrap_or("");
    market(prefix).map(|m| m.name.to_string()).unwrap_or_else(|| prefix.to_string())
}

/// "SIX:NESN" -> "NESN".
pub fn local_ticker(symbol: &str) -> &str {
    symbol.rsplit(':').next().unwrap_or(symbol)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contracts_both_ways() {
        let c = to_ibkr_contract("SIX:NESN").unwrap();
        assert_eq!((c.symbol.as_str(), c.primary_exch, c.currency), ("NESN", Some("EBS"), "CHF"));
        assert_eq!(to_ibkr_contract("BRK.B").unwrap().symbol, "BRK B");
        assert_eq!(to_ibkr_contract("XX:ABC"), None);
        assert_eq!(from_ibkr_contract("BRK B", "NYSE", "USD").as_deref(), Some("BRK.B"));
        assert_eq!(from_ibkr_contract("NESN", "EBS", "CHF").as_deref(), Some("SIX:NESN"));
        assert_eq!(from_ibkr_contract("X", "PINK", "USD"), None);
    }

    #[test]
    fn symbols_and_names() {
        assert!(SYMBOL_PATTERN.is_match("SIX:NESN"));
        assert!(SYMBOL_PATTERN.is_match("BRK.B"));
        assert!(!SYMBOL_PATTERN.is_match("aapl"));
        assert_eq!(normalize_symbol(" six: nesn "), "SIX:NESN");
        assert_eq!(nice_company_name("APPLE INC").as_deref(), Some("Apple Inc"));
        assert_eq!(nice_company_name("NESTLE SA-REG").as_deref(), Some("Nestle SA-Reg"));
        assert_eq!(nice_company_name("Meta Platforms").as_deref(), Some("Meta Platforms"));
        assert_eq!(market_name("SIX:NESN", None), "SIX Swiss Exchange");
        assert_eq!(market_name("AAPL", Some("NASDAQ")), "NASDAQ");
    }
}
