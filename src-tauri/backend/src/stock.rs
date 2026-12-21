//! One symbol on the watchlist and what the app has seen of its price.

use crate::util::to_number;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const HISTORY_LENGTH: usize = 60;

/// An alert: price above and/or below, a day move of at least `move` percent
/// either way, and/or `extremes` for a new 52-week high or low.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Alert {
    pub above: Option<f64>,
    pub below: Option<f64>,
    #[serde(rename = "move")]
    pub move_pct: Option<f64>,
    pub extremes: bool,
}

/// Cleans a saved or entered alert; None when it is empty or invalid.
pub fn normalize_alert(alert: &Value) -> Option<Alert> {
    if !alert.is_object() {
        return None;
    }
    let clean = |v: &Value| -> Result<Option<f64>, ()> {
        match v {
            Value::Null => Ok(None),
            Value::String(s) if s.is_empty() => Ok(None),
            other => match to_number(other) {
                Some(n) if n > 0.0 => Ok(Some(n)),
                _ => Err(()),
            },
        }
    };
    let (Ok(above), Ok(below), Ok(move_pct)) = (clean(&alert["above"]), clean(&alert["below"]), clean(&alert["move"])) else {
        return None;
    };
    let extremes = alert["extremes"] == true;
    if above.is_none() && below.is_none() && move_pct.is_none() && !extremes {
        return None;
    }
    Some(Alert { above, below, move_pct, extremes })
}

/// A price from a feed.
#[derive(Debug, Clone, PartialEq)]
pub struct Trade {
    pub symbol: String,
    pub price: f64,
    pub time: i64,
    pub currency: Option<String>,
    pub delayed: bool,
    pub is_close: bool,
}

#[derive(Debug, Clone, Default)]
struct Fired {
    above: bool,
    below: bool,
    move_pct: bool,
    high52: bool,
    low52: bool,
}

impl Fired {
    fn slot(&mut self, kind: &str) -> &mut bool {
        match kind {
            "above" => &mut self.above,
            "below" => &mut self.below,
            "move" => &mut self.move_pct,
            "high52" => &mut self.high52,
            _ => &mut self.low52,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Stock {
    pub symbol: String,
    pub price: Option<f64>,
    pub updated_at: Option<i64>,
    pub currency: Option<String>,
    pub prev_close: Option<f64>,
    pub delayed: bool,
    /// The price is a closing price, not a live trade.
    pub is_close: bool,
    pub error: Option<String>,
    /// First price seen since the app started.
    session_start: Option<f64>,
    history: Vec<f64>,
    pub alert: Option<Alert>,
    fired: Fired,
    /// bid/ask, day and 52-week range, dividends, hours, company
    pub details: Option<Value>,
}

impl Stock {
    pub fn new(symbol: &str) -> Self {
        Stock {
            symbol: symbol.to_string(),
            price: None,
            updated_at: None,
            currency: None,
            prev_close: None,
            delayed: false,
            is_close: false,
            error: None,
            session_start: None,
            history: Vec::new(),
            alert: None,
            fired: Fired::default(),
            details: None,
        }
    }

    /// From the saved watchlist entry.
    pub fn from_saved(saved: &Value) -> Option<Self> {
        let symbol = saved["symbol"].as_str()?;
        let mut s = Stock::new(symbol);
        s.price = saved["price"].as_f64();
        s.updated_at = saved["updatedAt"].as_f64().map(|v| v as i64);
        s.currency = saved["currency"].as_str().map(String::from);
        s.alert = normalize_alert(&saved["alert"]);
        Some(s)
    }

    /// Records a new price; returns the alerts that fired as (kind, threshold).
    pub fn update(&mut self, t: &Trade) -> Vec<(&'static str, f64)> {
        if self.session_start.is_none() || (self.is_close && !t.is_close) {
            self.session_start = Some(t.price);
        }
        self.price = Some(t.price);
        self.updated_at = Some(t.time);
        if let Some(c) = t.currency.as_ref().filter(|c| !c.is_empty()) {
            self.currency = Some(c.clone());
        }
        self.delayed = t.delayed;
        self.is_close = t.is_close;
        self.error = None;
        self.history.push(t.price);
        if self.history.len() > HISTORY_LENGTH {
            self.history.remove(0);
        }
        // Closing prices can be hours old; only live prices trigger alerts.
        if t.is_close {
            Vec::new()
        } else {
            self.check_alerts()
        }
    }

    pub fn set_prev_close(&mut self, value: f64) {
        if value.is_finite() && value > 0.0 {
            self.prev_close = Some(value);
        }
    }

    /// Sets or clears the alert. Each condition fires once when it becomes
    /// true, and again only after it was false.
    pub fn set_alert(&mut self, alert: Option<Alert>) {
        self.alert = alert;
        self.fired = Fired::default();
    }

    /// Percent change against the previous close.
    pub fn day_change(&self) -> Option<f64> {
        let (p, c) = (self.price?, self.prev_close?);
        Some((p - c) / c * 100.0)
    }

    /// Percent change since the first price this session.
    pub fn session_change(&self) -> Option<f64> {
        let (p, s) = (self.price?, self.session_start?);
        Some((p - s) / s * 100.0)
    }

    fn detail(&self, key: &str) -> Option<f64> {
        self.details.as_ref()?.get(key)?.as_f64().filter(|v| *v != 0.0)
    }

    fn check_alerts(&mut self) -> Vec<(&'static str, f64)> {
        let Some(alert) = self.alert.clone() else { return Vec::new() };
        let price = self.price.unwrap_or(0.0);
        let mut checks: Vec<(&'static str, f64, bool)> = Vec::new();
        if let Some(a) = alert.above {
            checks.push(("above", a, price >= a));
        }
        if let Some(b) = alert.below {
            checks.push(("below", b, price <= b));
        }
        if let (Some(m), Some(dc)) = (alert.move_pct, self.day_change()) {
            checks.push(("move", m, dc.abs() >= m));
        }
        if alert.extremes {
            if let Some(h) = self.detail("high52") {
                checks.push(("high52", h, price >= h));
            }
            if let Some(l) = self.detail("low52") {
                checks.push(("low52", l, price <= l));
            }
        }
        let mut fired = Vec::new();
        for (kind, threshold, hit) in checks {
            let slot = self.fired.slot(kind);
            if hit && !*slot {
                fired.push((kind, threshold));
            }
            *slot = hit;
        }
        fired
    }

    /// What is saved to disk.
    pub fn to_stored(&self) -> Value {
        json!({
            "symbol": self.symbol, "price": self.price, "updatedAt": self.updated_at,
            "currency": self.currency, "alert": self.alert,
        })
    }

    /// What is sent to the window.
    pub fn to_view(&self) -> Value {
        json!({
            "symbol": self.symbol,
            "price": self.price,
            "currency": self.currency,
            "updatedAt": self.updated_at,
            "delayed": self.delayed,
            "isClose": self.is_close,
            "error": self.error,
            "prevClose": self.prev_close,
            "dayChange": self.day_change(),
            "sessionChange": self.session_change(),
            "history": self.history,
            "alert": self.alert,
            "details": self.details,
        })
    }
}

/// A trade at `price` now, for tests.
#[cfg(test)]
pub fn trade(symbol: &str, price: f64) -> Trade {
    Trade { symbol: symbol.into(), price, time: crate::util::now_ms(), currency: Some("USD".into()), delayed: false, is_close: false }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_alert(alert: Value) -> Stock {
        let mut s = Stock::new("AAPL");
        s.set_alert(normalize_alert(&alert));
        s
    }

    #[test]
    fn tracks_price_and_changes() {
        let mut s = Stock::new("AAPL");
        assert_eq!(s.day_change(), None);
        s.update(&trade("AAPL", 100.0));
        s.set_prev_close(95.0);
        s.update(&trade("AAPL", 104.5));
        assert!((s.day_change().unwrap() - 10.0).abs() < 1e-9);
        assert!((s.session_change().unwrap() - 4.5).abs() < 1e-9);
        assert_eq!(s.to_view()["history"], json!([100.0, 104.5]));
        assert_eq!(s.currency.as_deref(), Some("USD"));
    }

    #[test]
    fn keeps_sixty_prices() {
        let mut s = Stock::new("AAPL");
        for i in 0..70 {
            s.update(&trade("AAPL", 100.0 + i as f64));
        }
        assert_eq!(s.to_view()["history"].as_array().unwrap().len(), 60);
    }

    #[test]
    fn alert_fires_once_per_crossing() {
        let mut s = with_alert(json!({ "above": 110, "below": 90 }));
        assert!(s.update(&trade("AAPL", 100.0)).is_empty());
        assert_eq!(s.update(&trade("AAPL", 111.0)), vec![("above", 110.0)]);
        assert!(s.update(&trade("AAPL", 112.0)).is_empty());
        assert!(s.update(&trade("AAPL", 100.0)).is_empty());
        assert_eq!(s.update(&trade("AAPL", 110.0)), vec![("above", 110.0)]);
        assert_eq!(s.update(&trade("AAPL", 89.0)), vec![("below", 90.0)]);
    }

    #[test]
    fn closing_prices_never_alert() {
        let mut s = with_alert(json!({ "above": 110 }));
        let mut t = trade("AAPL", 120.0);
        t.is_close = true;
        assert!(s.update(&t).is_empty());
    }

    #[test]
    fn move_and_extremes() {
        let mut s = with_alert(json!({ "move": 5, "extremes": true }));
        s.set_prev_close(100.0);
        s.details = Some(json!({ "high52": 130, "low52": 80 }));
        assert!(s.update(&trade("AAPL", 103.0)).is_empty());
        assert_eq!(s.update(&trade("AAPL", 94.0)), vec![("move", 5.0)]);
        assert_eq!(s.update(&trade("AAPL", 131.0)), vec![("high52", 130.0)]);
    }

    #[test]
    fn alerts_are_cleaned() {
        assert_eq!(normalize_alert(&json!({ "above": "", "below": null })), None);
        assert_eq!(normalize_alert(&json!({ "above": -1 })), None);
        assert_eq!(normalize_alert(&json!({ "above": "12.5" })).unwrap().above, Some(12.5));
        assert!(normalize_alert(&json!({ "extremes": true })).unwrap().extremes);
        assert_eq!(normalize_alert(&Value::Null), None);
    }

    #[test]
    fn saved_round_trip() {
        let mut s = with_alert(json!({ "above": 5 }));
        s.update(&trade("AAPL", 4.0));
        let back = Stock::from_saved(&s.to_stored()).unwrap();
        assert_eq!(back.price, Some(4.0));
        assert_eq!(back.alert, s.alert);
    }
}
