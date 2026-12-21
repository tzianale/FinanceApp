//! Words the app shows outside its pages: the tray menu and tooltip, and
//! notifications (alerts, fills, order tickets, the DayTrader stopping).

use crate::summary::Notice;
use crate::util::{fmt_grouped, to_fixed};
use serde_json::Value;

const MAX_MENU_STOCKS: usize = 10;
const MAX_TOOLTIP_STOCKS: usize = 4;

fn percent(v: f64) -> String {
    format!("{}{}%", if v >= 0.0 { "+" } else { "" }, to_fixed(v, 2))
}

fn change_of(stock: &Value) -> Option<f64> {
    stock["dayChange"].as_f64().or_else(|| stock["sessionChange"].as_f64())
}

/// One line per stock (a stock view), e.g. "AAPL  231.20 USD  +1.25%".
pub fn stock_line(stock: &Value) -> String {
    let symbol = stock["symbol"].as_str().unwrap_or("");
    let Some(price) = stock["price"].as_f64() else { return format!("{symbol}  –") };
    let currency = stock["currency"].as_str().map(|c| format!(" {c}")).unwrap_or_default();
    let mut parts = vec![symbol.to_string(), format!("{}{currency}", fmt_grouped(price, 2, 2))];
    if let Some(c) = change_of(stock) {
        parts.push(percent(c));
    }
    parts.join("  ")
}

/// Lines for the watchlist part of the menu, with "N more" when it doesn't fit.
pub fn menu_stock_lines(stocks: &[Value]) -> Vec<String> {
    let mut lines: Vec<String> = stocks.iter().take(MAX_MENU_STOCKS).map(stock_line).collect();
    if stocks.len() > MAX_MENU_STOCKS {
        lines.push(format!("{} more…", stocks.len() - MAX_MENU_STOCKS));
    }
    lines
}

/// Tooltip shown when hovering the tray icon.
pub fn tooltip(stocks: &[Value], status_label: &str) -> String {
    let mut lines = vec!["Firn AI".to_string(), status_label.to_string()];
    lines.extend(stocks.iter().take(MAX_TOOLTIP_STOCKS).map(stock_line));
    if stocks.len() > MAX_TOOLTIP_STOCKS {
        lines.push(format!("and {} more", stocks.len() - MAX_TOOLTIP_STOCKS));
    }
    lines.retain(|l| !l.is_empty());
    lines.join("\n")
}

/// Short text next to the macOS menu bar icon: the first stock's change.
pub fn menu_bar_title(stocks: &[Value]) -> String {
    let Some(first) = stocks.iter().find(|s| !s["price"].is_null()) else { return String::new() };
    let symbol = first["symbol"].as_str().unwrap_or("");
    match change_of(first) {
        Some(c) => format!("{symbol} {}", percent(c)),
        None => symbol.to_string(),
    }
}

pub fn status_label(status: &str) -> &'static str {
    match status {
        "live" => "Live prices",
        "demo" => "Demo data",
        "connecting" => "Connecting…",
        "offline" => "Offline, retrying",
        "no-gateway" => "TWS not running",
        "client-id-in-use" => "TWS client ID in use",
        _ => "",
    }
}

/// A price alert that fired.
pub struct AlertEvent {
    pub symbol: String,
    pub kind: &'static str,
    pub threshold: f64,
    pub price: f64,
    pub currency: Option<String>,
    pub day_change: Option<f64>,
}

pub fn alert_notice(a: &AlertEvent) -> Notice {
    let money = |v: f64| format!("{}{}", to_fixed(v, 2), a.currency.as_ref().map(|c| format!(" {c}")).unwrap_or_default());
    let s = &a.symbol;
    let title = match a.kind {
        "above" => format!("{s} is above {}", money(a.threshold)),
        "below" => format!("{s} is below {}", money(a.threshold)),
        "move" => format!("{s} moved {} today", a.day_change.map(percent).unwrap_or_else(|| format!("{}%", crate::util::js_num(a.threshold)))),
        "high52" => format!("{s} hit a 52-week high"),
        "low52" => format!("{s} hit a 52-week low"),
        _ => format!("{s} alert"),
    };
    let today = match a.day_change {
        Some(c) if a.kind != "move" => format!(", {} today", percent(c)),
        _ => String::new(),
    };
    Notice { title, body: format!("Now {}{today}.", money(a.price)) }
}

/// Notification text for a new fill (a trade row).
pub fn fill_notice(trade: &Value) -> Notice {
    let verb = if trade["side"] == "sell" { "Sold" } else { "Bought" };
    let shares = trade["shares"].as_f64().map(crate::util::js_num).unwrap_or_default();
    let price = match trade["price"].as_f64() {
        Some(p) => format!(" at {} {}", to_fixed(p, 2), trade["currency"].as_str().unwrap_or("")),
        None => String::new(),
    };
    Notice { title: format!("{verb} {shares} {}", trade["symbol"].as_str().unwrap_or("")), body: format!("Filled{}.", price.trim_end()) }
}

/// A new ticket waiting for the user; None for the DayTrader, which sends its own orders.
pub fn proposal_notice(change: &Value) -> Option<Notice> {
    let p = &change["proposal"];
    let source = p["source"]["name"].as_str().unwrap_or("");
    if change["what"] != "proposed" || !p.is_object() || source.starts_with("DayTrader") {
        return None;
    }
    Some(Notice {
        title: format!(
            "Order ticket to review: {} {} {}",
            if p["side"] == "sell" { "Sell" } else { "Buy" },
            p["quantity"].as_f64().map(crate::util::js_num).unwrap_or_default(),
            p["symbol"].as_str().unwrap_or("")
        ),
        body: format!("Proposed by {source}. Nothing is sent until you confirm."),
    })
}

pub fn daytrader_stopped_notice(reason: &str, review: &Value) -> Notice {
    let pnl = review["pnlBase"].as_f64().unwrap_or(0.0);
    let pnl = format!("{}{} {}", if pnl >= 0.0 { "+" } else { "" }, to_fixed(pnl, 2), review["baseCurrency"].as_str().unwrap_or(""));
    Notice { title: format!("DayTrader stopped · {pnl}"), body: reason.to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tray_lines() {
        let stocks: Vec<Value> = vec![
            json!({ "symbol": "AAPL", "price": 1231.2, "currency": "USD", "dayChange": 1.254, "sessionChange": null }),
            json!({ "symbol": "NESN", "price": null }),
            json!({ "symbol": "X", "price": 5, "currency": null, "dayChange": null, "sessionChange": -0.5 }),
        ];
        assert_eq!(stock_line(&stocks[0]), "AAPL  1,231.20 USD  +1.25%");
        assert_eq!(stock_line(&stocks[1]), "NESN  –");
        assert_eq!(stock_line(&stocks[2]), "X  5.00  -0.50%");
        assert_eq!(tooltip(&stocks, "Live prices").lines().count(), 5);
        assert_eq!(menu_bar_title(&stocks), "AAPL +1.25%");
        let many: Vec<Value> = (0..12).map(|i| json!({ "symbol": format!("S{i}"), "price": null })).collect();
        assert_eq!(menu_stock_lines(&many).last().unwrap(), "2 more…");
        assert_eq!(tooltip(&[], ""), "Firn AI");
    }

    #[test]
    fn notices() {
        let a = AlertEvent { symbol: "AAPL".into(), kind: "above", threshold: 200.0, price: 201.5, currency: Some("USD".into()), day_change: Some(1.5) };
        let n = alert_notice(&a);
        assert_eq!((n.title.as_str(), n.body.as_str()), ("AAPL is above 200.00 USD", "Now 201.50 USD, +1.50% today."));
        let f = fill_notice(&json!({ "side": "sell", "shares": 50, "symbol": "UBSG", "price": 26.9, "currency": "CHF" }));
        assert_eq!((f.title.as_str(), f.body.as_str()), ("Sold 50 UBSG", "Filled at 26.90 CHF."));
        let p = json!({ "what": "proposed", "proposal": { "side": "buy", "quantity": 5, "symbol": "AAPL", "source": { "name": "Claude" } } });
        assert_eq!(proposal_notice(&p).unwrap().title, "Order ticket to review: Buy 5 AAPL");
        let d = json!({ "what": "proposed", "proposal": { "source": { "name": "DayTrader · Trend rules" } } });
        assert_eq!(proposal_notice(&d), None);
        let s = daytrader_stopped_notice("Stopped by you.", &json!({ "pnlBase": -12.345, "baseCurrency": "USD" }));
        assert_eq!(s.title, "DayTrader stopped · -12.35 USD");
    }
}
