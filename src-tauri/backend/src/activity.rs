//! Trades and open orders from IBKR, free of the TWS connection so they can
//! be tested alone. Read-only: nothing here sends orders.

use crate::tz::zoned_to_utc;
use crate::util::{fmt_grouped, local_ms};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// TWS sends a huge number when a value doesn't apply, e.g. no realized P/L on a buy.
pub fn clean(v: f64) -> Option<f64> {
    (v.is_finite() && v.abs() < 1e300).then_some(v)
}

/// Execution time as TWS writes it: "20261221  14:32:10", "20261221-14:32:10"
/// or with a zone, "20261221 14:32:10 US/Eastern". Without a zone it is the
/// local time of the computer running TWS, which is assumed to be this one.
pub fn parse_exec_time(text: &str) -> Option<i64> {
    let text = text.trim();
    if text.len() < 8 || !text[..8].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (y, mo, d): (i32, u32, u32) = (text[0..4].parse().ok()?, text[4..6].parse().ok()?, text[6..8].parse().ok()?);
    let rest = text[8..].trim_start_matches([' ', '\t', '-']);
    if rest.len() == text[8..].len() {
        return None; // needs a separator
    }
    let mut parts = rest.split_whitespace();
    let clock = parts.next()?;
    let zone = parts.next();
    let mut hms = clock.split(':');
    let h: u32 = hms.next()?.parse().ok()?;
    let mi: u32 = hms.next()?.parse().ok()?;
    let s: u32 = hms.next()?.get(..2)?.parse().ok()?;
    match zone {
        Some(z) => zoned_to_utc(y, mo, d, h, mi, s, z).or_else(|| local_ms(y, mo, d, h, mi, s)),
        None => local_ms(y, mo, d, h, mi, s),
    }
}

/// The parts of an execution the app keeps.
#[derive(Debug, Clone, PartialEq)]
pub struct Execution {
    pub exec_id: String,
    pub order_key: String,
    pub time: Option<i64>,
    pub account: String,
    pub symbol: String,
    pub sec_type: String,
    pub currency: String,
    pub side: &'static str,
    pub shares: f64,
    pub price: f64,
}

/// A commission report, by execution id.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Commission {
    pub commission: f64,
    pub currency: String,
    pub realized_pnl: f64,
}

/// One order's fills together.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeRow {
    pub key: String,
    pub account: String,
    pub symbol: String,
    pub sec_type: String,
    pub currency: String,
    pub side: String,
    pub shares: f64,
    pub time: Option<i64>,
    pub commission: Option<f64>,
    pub commission_currency: Option<String>,
    #[serde(rename = "realizedPnL")]
    pub realized_pnl: Option<f64>,
    pub fills: u32,
    pub price: Option<f64>,
}

/// Groups partial fills of one order into one trade: total shares, average
/// price, summed commission and realized P/L. Newest first.
pub fn build_trades<'a>(executions: impl IntoIterator<Item = &'a Execution>, commissions: &HashMap<String, Commission>) -> Vec<TradeRow> {
    let mut order: Vec<String> = Vec::new();
    let mut by_order: HashMap<String, (TradeRow, f64)> = HashMap::new();
    for e in executions {
        let (t, value) = by_order.entry(e.order_key.clone()).or_insert_with(|| {
            order.push(e.order_key.clone());
            (
                TradeRow {
                    key: e.order_key.clone(),
                    account: e.account.clone(),
                    symbol: e.symbol.clone(),
                    sec_type: e.sec_type.clone(),
                    currency: e.currency.clone(),
                    side: e.side.to_string(),
                    shares: 0.0,
                    time: None,
                    commission: None,
                    commission_currency: None,
                    realized_pnl: None,
                    fills: 0,
                    price: None,
                },
                0.0,
            )
        });
        t.shares += e.shares;
        *value += e.shares * e.price;
        t.fills += 1;
        if let Some(time) = e.time {
            if t.time.is_none_or(|x| time > x) {
                t.time = Some(time);
            }
        }
        if let Some(c) = commissions.get(&e.exec_id) {
            if let Some(commission) = clean(c.commission) {
                t.commission = Some(t.commission.unwrap_or(0.0) + commission);
                if !c.currency.is_empty() {
                    t.commission_currency = Some(c.currency.clone());
                }
            }
            if let Some(realized) = clean(c.realized_pnl) {
                t.realized_pnl = Some(t.realized_pnl.unwrap_or(0.0) + realized);
            }
        }
    }
    let mut out: Vec<TradeRow> = order
        .into_iter()
        .map(|k| {
            let (mut t, value) = by_order.remove(&k).unwrap();
            t.price = if t.shares != 0.0 { Some(value / t.shares) } else { None };
            t
        })
        .collect();
    out.sort_by(|a, b| b.time.unwrap_or(0).cmp(&a.time.unwrap_or(0)));
    out
}

/// Statuses of orders that are done; they leave the open orders list.
pub fn is_finished_order(status: &str) -> bool {
    matches!(status, "Filled" | "Cancelled" | "ApiCancelled" | "Inactive")
}

/// An open order as the Portfolio page shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderRow {
    pub key: String,
    pub account: String,
    pub symbol: String,
    pub sec_type: String,
    pub currency: String,
    pub side: String,
    pub quantity: f64,
    pub filled: f64,
    #[serde(rename = "type")]
    pub order_type: String,
    pub limit: Option<f64>,
    pub stop: Option<f64>,
    pub tif: String,
    pub status: String,
}

/// Plain words for an order's type and prices, e.g. "Limit 215.00" or "Stop 112.00".
pub fn describe_order_type(o: &OrderRow) -> String {
    let format = |v: f64| fmt_grouped(v, 2, 4);
    let lmt = o.limit.filter(|v| *v != 0.0).map(format);
    let stp = o.stop.filter(|v| *v != 0.0).map(format);
    match o.order_type.as_str() {
        "MKT" => "Market".into(),
        "LMT" => lmt.map(|l| format!("Limit {l}")).unwrap_or_else(|| "Limit".into()),
        "STP" => stp.map(|s| format!("Stop {s}")).unwrap_or_else(|| "Stop".into()),
        "STP LMT" => {
            let parts: Vec<String> = [stp.map(|s| format!("Stop {s}")), lmt.map(|l| format!("limit {l}"))].into_iter().flatten().collect();
            if parts.is_empty() {
                "Stop limit".into()
            } else {
                parts.join(", ")
            }
        }
        "TRAIL" => "Trailing stop".into(),
        "MOC" => "Market on close".into(),
        "LOC" => lmt.map(|l| format!("Limit on close {l}")).unwrap_or_else(|| "Limit on close".into()),
        "" => "Order".into(),
        other => other.into(),
    }
}

/// "Submitted" and friends, in words people use.
pub fn describe_order_status(status: &str) -> String {
    match status {
        "Submitted" => "Working",
        "PreSubmitted" => "Waiting",
        "PendingSubmit" | "ApiPending" => "Sending",
        "PendingCancel" => "Cancelling",
        "" => "Unknown",
        other => other,
    }
    .into()
}

/// Recent trades and open orders, as a feed reports them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Activity {
    pub trades: Vec<TradeRow>,
    pub orders: Vec<OrderRow>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exec(id: &str, key: &str, time: i64, shares: f64, price: f64) -> Execution {
        Execution {
            exec_id: id.into(),
            order_key: key.into(),
            time: Some(time),
            account: "DU1".into(),
            symbol: "AAPL".into(),
            sec_type: "STK".into(),
            currency: "USD".into(),
            side: "buy",
            shares,
            price,
        }
    }

    #[test]
    fn exec_times() {
        assert_eq!(parse_exec_time("20261221 14:32:10 US/Eastern"), zoned_to_utc(2026, 12, 21, 14, 32, 10, "US/Eastern"));
        assert_eq!(parse_exec_time("20261221  14:32:10"), local_ms(2026, 12, 21, 14, 32, 10));
        assert_eq!(parse_exec_time("20261221-14:32:10"), local_ms(2026, 12, 21, 14, 32, 10));
        assert_eq!(parse_exec_time("20261221 14:32:10 Bogus/Zone"), local_ms(2026, 12, 21, 14, 32, 10));
        assert_eq!(parse_exec_time("yesterday"), None);
    }

    #[test]
    fn groups_partial_fills() {
        let mut c = HashMap::new();
        c.insert("e1".to_string(), Commission { commission: 1.0, currency: "USD".into(), realized_pnl: 1.7976931348623157e308 });
        c.insert("e2".to_string(), Commission { commission: 0.5, currency: "USD".into(), realized_pnl: 3.0 });
        let trades = build_trades(&[exec("e1", "perm:1", 10, 10.0, 100.0), exec("e2", "perm:1", 20, 30.0, 104.0), exec("e3", "perm:2", 30, 1.0, 5.0)], &c);
        assert_eq!(trades.len(), 2);
        assert_eq!(trades[0].key, "perm:2");
        let t = &trades[1];
        assert_eq!((t.shares, t.fills, t.time), (40.0, 2, Some(20)));
        assert_eq!(t.price, Some(103.0));
        assert_eq!((t.commission, t.realized_pnl), (Some(1.5), Some(3.0)));
    }

    #[test]
    fn order_words() {
        let mut o = OrderRow {
            key: "k".into(),
            account: "a".into(),
            symbol: "AAPL".into(),
            sec_type: "STK".into(),
            currency: "USD".into(),
            side: "buy".into(),
            quantity: 1.0,
            filled: 0.0,
            order_type: "LMT".into(),
            limit: Some(215.0),
            stop: None,
            tif: "DAY".into(),
            status: "Submitted".into(),
        };
        assert_eq!(describe_order_type(&o), "Limit 215.00");
        o.order_type = "STP LMT".into();
        o.stop = Some(210.0);
        assert_eq!(describe_order_type(&o), "Stop 210.00, limit 215.00");
        assert_eq!(describe_order_status("PreSubmitted"), "Waiting");
        assert!(is_finished_order("ApiCancelled"));
    }
}
