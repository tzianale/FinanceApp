//! The DayTrader's mandate (what you allow it to do) and the risk gate every
//! decision passes before it becomes an order. The gate is code, not a
//! prompt: a brain can't talk its way past it.

use crate::util::{js_round, round2};

/// JS Number(): NaN for anything that isn't a number.
fn to_number(v: &Value) -> f64 {
    crate::util::to_number(v).unwrap_or(f64::NAN)
}
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const INTERVALS: [i64; 4] = [1, 5, 15, 30];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mandate {
    pub symbols: Vec<String>,
    /// "claude" | "rules" | "http"
    pub brain: String,
    pub url: String,
    pub interval_min: i64,
    /// Per stock, in the stock's currency.
    pub max_position_value: f64,
    /// Orders sent, all stocks together.
    pub max_trades_per_day: i64,
    /// In the account's base currency: stop and close everything at this loss.
    pub daily_loss_stop: f64,
    /// Close positions this long before the market closes.
    pub flatten_minutes: i64,
}

impl Default for Mandate {
    fn default() -> Self {
        Mandate { symbols: vec![], brain: "claude".into(), url: String::new(), interval_min: 15, max_position_value: 2000.0, max_trades_per_day: 6, daily_loss_stop: 200.0, flatten_minutes: 10 }
    }
}

/// The saved mandate over the defaults, as the window shows it.
pub fn with_defaults(saved: Option<&Value>) -> Value {
    let mut m = serde_json::to_value(Mandate::default()).unwrap();
    if let (Some(o), Some(saved)) = (m.as_object_mut(), saved.and_then(Value::as_object)) {
        for (k, v) in saved {
            o.insert(k.clone(), v.clone());
        }
    }
    m
}

fn clamp(v: &Value, lo: f64, hi: f64, fallback: f64) -> f64 {
    let n = to_number(v);
    if n.is_finite() {
        n.clamp(lo, hi)
    } else {
        fallback
    }
}

fn local_url(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    let host = u.host_str()?;
    (u.scheme() == "http" && ["127.0.0.1", "localhost", "[::1]"].contains(&host)).then(|| u.to_string())
}

/// Checks a mandate from the window; symbols must be on the watchlist.
pub fn normalize_mandate(input: &Value, allowed: &[String]) -> Result<Mandate, String> {
    let m = with_defaults(Some(input));
    let d = Mandate::default();
    let mut symbols: Vec<String> = Vec::new();
    for s in m["symbols"].as_array().into_iter().flatten() {
        let s = crate::util::to_text(s).to_uppercase();
        if !symbols.contains(&s) {
            symbols.push(s);
        }
    }
    if symbols.is_empty() {
        return Err("Pick at least one stock.".into());
    }
    if symbols.len() > 5 {
        return Err("Pick at most five stocks.".into());
    }
    let unknown: Vec<&str> = symbols.iter().filter(|s| !allowed.contains(s)).map(String::as_str).collect();
    if !unknown.is_empty() {
        return Err(format!("{} isn't on your watchlist.", unknown.join(", ")));
    }
    let brain = m["brain"].as_str().unwrap_or("");
    if !["claude", "rules", "http"].contains(&brain) {
        return Err("Unknown decision maker.".into());
    }
    let url = if brain == "http" {
        local_url(&crate::util::to_text(&m["url"])).ok_or("Your model's address must be on this computer, like http://127.0.0.1:8000/decide.")?
    } else {
        String::new()
    };
    let interval = to_number(&m["intervalMin"]);
    Ok(Mandate {
        symbols,
        brain: brain.into(),
        url,
        interval_min: if INTERVALS.iter().any(|i| *i as f64 == interval) { interval as i64 } else { d.interval_min },
        max_position_value: js_round(clamp(&m["maxPositionValue"], 50.0, 1_000_000.0, d.max_position_value)),
        max_trades_per_day: js_round(clamp(&m["maxTradesPerDay"], 1.0, 100.0, d.max_trades_per_day as f64)) as i64,
        daily_loss_stop: js_round(clamp(&m["dailyLossStop"], 10.0, 1_000_000.0, d.daily_loss_stop)),
        flatten_minutes: js_round(clamp(&m["flattenMinutes"], 2.0, 120.0, d.flatten_minutes as f64)) as i64,
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub action: String,
    pub quantity: i64,
    pub limit_price: Option<f64>,
    pub reason: String,
}

/// Shape check on what a brain returned; anything odd is an error.
pub fn parse_decision(raw: &Value) -> Result<Decision, String> {
    let action = crate::util::to_text(&raw["action"]).to_lowercase();
    if !["buy", "sell", "hold"].contains(&action.as_str()) {
        return Err("The decision had no valid action (buy, sell or hold).".into());
    }
    let reason: String = crate::util::to_text(&raw["reason"]).trim().chars().take(400).collect();
    if action == "hold" {
        return Ok(Decision { action, quantity: 0, limit_price: None, reason });
    }
    let quantity = to_number(&raw["quantity"]);
    let limit = if raw.get("limitPrice").is_some_and(|v| !v.is_null()) { to_number(&raw["limitPrice"]) } else { to_number(&raw["limit_price"]) };
    if !(quantity.is_finite() && quantity.fract() == 0.0 && quantity > 0.0) {
        return Err("The decision's quantity must be a whole number above zero.".into());
    }
    if !(limit > 0.0) {
        return Err("The decision's limit price must be above zero.".into());
    }
    Ok(Decision { action, quantity: quantity as i64, limit_price: Some(round2(limit)), reason })
}

#[derive(Clone, Debug, PartialEq)]
pub struct GateOrder {
    pub side: String,
    pub quantity: i64,
    pub limit_price: f64,
}

pub struct GateCtx<'a> {
    pub price: Option<f64>,
    /// Shares the DayTrader holds in this stock (it never shorts).
    pub position: i64,
    pub trades_today: i64,
    /// An order for this stock is still working.
    pub pending: bool,
    /// Inside the flatten window before the close.
    pub closing: bool,
    pub mandate: &'a Mandate,
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    Hold,
    Blocked(String),
    Send { order: GateOrder, cut: bool },
}

/// The risk gate: the order to send (quantity may be cut to fit), or why nothing goes out.
pub fn vet_decision(d: &Decision, ctx: &GateCtx) -> Verdict {
    if d.action == "hold" {
        return Verdict::Hold;
    }
    let blocked = |s: String| Verdict::Blocked(s);
    if ctx.pending {
        return blocked("An order for this stock is still working".into());
    }
    if ctx.trades_today >= ctx.mandate.max_trades_per_day {
        return blocked(format!("Used all {} trades for today", ctx.mandate.max_trades_per_day));
    }
    let Some(price) = ctx.price.filter(|p| *p > 0.0) else { return blocked("No current price".into()) };
    let limit = d.limit_price.unwrap_or(0.0);
    // Limits within 1% of the price: close enough to fill, far enough from a typo.
    if (limit - price).abs() / price > 0.01 {
        return blocked(format!("Limit {} is more than 1% from the price {}", crate::util::js_num(limit), crate::util::js_num(price)));
    }
    if d.action == "sell" {
        if ctx.position <= 0 {
            return blocked("Nothing to sell; the DayTrader doesn't short".into());
        }
        return Verdict::Send { order: GateOrder { side: "sell".into(), quantity: d.quantity.min(ctx.position), limit_price: limit }, cut: false };
    }
    if ctx.closing {
        return blocked("No new buys this close to the market close".into());
    }
    let room = ((ctx.mandate.max_position_value - ctx.position as f64 * price) / limit).floor() as i64;
    if room <= 0 {
        return blocked(format!("Already at the {} position limit", crate::util::js_num(ctx.mandate.max_position_value)));
    }
    let quantity = d.quantity.min(room);
    Verdict::Send { order: GateOrder { side: "buy".into(), quantity, limit_price: limit }, cut: quantity < d.quantity }
}

impl Decision {
    pub fn to_json(&self) -> Value {
        json!({ "action": self.action, "quantity": self.quantity, "limitPrice": self.limit_price, "reason": self.reason })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mandate_watchlist_only_local_model_only() {
        let allowed = vec!["AAPL".to_string(), "NVDA".to_string()];
        assert!(normalize_mandate(&json!({ "symbols": [] }), &allowed).unwrap_err().contains("at least one"));
        assert!(normalize_mandate(&json!({ "symbols": ["TSLA"] }), &allowed).unwrap_err().contains("TSLA isn't on your watchlist"));
        assert!(normalize_mandate(&json!({ "symbols": ["AAPL"], "brain": "http", "url": "https://example.com/decide" }), &allowed).unwrap_err().contains("on this computer"));
        let m = normalize_mandate(&json!({ "symbols": ["aapl"], "brain": "http", "url": "http://127.0.0.1:8000/decide", "intervalMin": 7, "maxTradesPerDay": 0 }), &allowed).unwrap();
        assert_eq!((m.symbols, m.interval_min, m.max_trades_per_day, m.url.as_str()), (vec!["AAPL".to_string()], 15, 1, "http://127.0.0.1:8000/decide"));
    }

    #[test]
    fn risk_gate() {
        let mandate = Mandate { max_position_value: 1000.0, max_trades_per_day: 3, ..Default::default() };
        let ctx = |position, trades_today, pending, closing| GateCtx { price: Some(100.0), position, trades_today, pending, closing, mandate: &mandate };
        let d = |action: &str, quantity: f64, limit: f64| parse_decision(&json!({ "action": action, "quantity": quantity, "limitPrice": limit, "reason": "r" })).unwrap();
        let reason = |v: Verdict| match v {
            Verdict::Blocked(r) => r,
            other => panic!("{other:?}"),
        };
        assert_eq!(vet_decision(&d("buy", 5.0, 100.1), &ctx(0, 0, false, false)), Verdict::Send { order: GateOrder { side: "buy".into(), quantity: 5, limit_price: 100.1 }, cut: false });
        assert_eq!(vet_decision(&d("buy", 50.0, 100.0), &ctx(0, 0, false, false)), Verdict::Send { order: GateOrder { side: "buy".into(), quantity: 10, limit_price: 100.0 }, cut: true });
        assert!(reason(vet_decision(&d("buy", 1.0, 100.0), &ctx(10, 0, false, false))).contains("position limit"));
        assert!(reason(vet_decision(&d("sell", 1.0, 100.0), &ctx(0, 0, false, false))).contains("doesn't short"));
        assert!(matches!(vet_decision(&d("sell", 9.0, 99.9), &ctx(4, 0, false, false)), Verdict::Send { order: GateOrder { quantity: 4, .. }, .. }));
        assert!(reason(vet_decision(&d("buy", 1.0, 103.0), &ctx(0, 0, false, false))).contains("more than 1%"));
        assert!(reason(vet_decision(&d("buy", 1.0, 100.0), &ctx(0, 3, false, false))).contains("all 3 trades"));
        assert!(reason(vet_decision(&d("buy", 1.0, 100.0), &ctx(0, 0, false, true))).contains("close to the market close"));
        assert!(reason(vet_decision(&d("buy", 1.0, 100.0), &ctx(0, 0, true, false))).contains("still working"));
        assert!(parse_decision(&json!({ "action": "short" })).unwrap_err().contains("no valid action"));
        assert!(parse_decision(&json!({ "action": "buy", "quantity": 1.5, "limitPrice": 1 })).unwrap_err().contains("whole number"));
    }
}
