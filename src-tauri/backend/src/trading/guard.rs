//! The checks every order proposal must pass, whoever proposed it (Claude,
//! the Options Scout, the DayTrader, later the user's own bots). Pure
//! functions; the limits come from the user's settings and nothing a
//! proposal says can change them.

use crate::symbol::ORDER_SYMBOL;
use crate::util::{fmt_grouped, js_round, to_fixed, to_number, to_text};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// The kill switch: off means no proposal can be made or sent.
    pub enabled: bool,
    /// Per order, in the account's base currency.
    pub max_order_value: f64,
    /// All orders sent today together, in the base currency.
    pub max_day_value: f64,
    /// A limit price may be at most this many percent from the last price.
    pub max_price_gap: f64,
}

pub const DEFAULT_LIMITS: Limits = Limits { enabled: false, max_order_value: 1000.0, max_day_value: 5000.0, max_price_gap: 5.0 };

const TIFS: &[&str] = &["DAY", "GTC"];
/// Delayed prices are 15 minutes late.
const PRICE_MAX_AGE_MS: i64 = 30 * 60_000;

/// IBKR paper trading accounts start with D (DU…, DF…); the demo is simulated.
pub fn is_paper_account(id: Option<&str>) -> bool {
    let Some(id) = id else { return false };
    if id == "DEMO" {
        return true;
    }
    let rest = match id.strip_prefix('D') {
        Some(r) => r,
        None => return false,
    };
    let rest = match rest.chars().next() {
        Some(c) if c.is_ascii_uppercase() => &rest[1..],
        _ => rest,
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
}

/// Cleans user-entered limits; anything invalid keeps the previous value.
pub fn normalize_limits(changes: &Value, current: &Limits) -> Limits {
    let mut next = *current;
    if let Some(b) = changes["enabled"].as_bool() {
        next.enabled = b;
    }
    for (key, slot) in [("maxOrderValue", &mut next.max_order_value), ("maxDayValue", &mut next.max_day_value), ("maxPriceGap", &mut next.max_price_gap)] {
        let v = &changes[key];
        if !v.is_null() {
            if let Some(n) = to_number(v).filter(|n| *n > 0.0) {
                *slot = n;
            }
        }
    }
    next.max_price_gap = next.max_price_gap.min(20.0);
    next
}

/// Limits as saved; missing or invalid values take the defaults.
pub fn limits_from(saved: &Value) -> Limits {
    normalize_limits(saved, &DEFAULT_LIMITS)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Leg {
    pub action: String,
    pub right: String,
    pub strike: f64,
    pub expiry: String,
}

/// An order as a proposal source sends it, after parsing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub symbol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strategy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legs: Option<Vec<Leg>>,
    pub side: String,
    pub quantity: f64,
    pub limit_price: f64,
    pub tif: String,
    #[serde(default)]
    pub reason: String,
}

impl Order {
    pub fn is_option(&self) -> bool {
        self.kind.as_deref() == Some("option")
    }
}

fn reason_of(input: &Value) -> String {
    to_text(&input["reason"]).trim().chars().take(600).collect()
}

fn number(input: &Value, key: &str) -> f64 {
    match &input[key] {
        Value::Null => f64::NAN, // undefined in JS
        v => to_number(v).unwrap_or(f64::NAN),
    }
}

fn tif_of(input: &Value) -> String {
    match &input["tif"] {
        Value::Null => "DAY".into(),
        v => to_text(v).to_uppercase(),
    }
}

fn is_int(v: f64) -> bool {
    v.is_finite() && v.fract() == 0.0
}

/// A stock order.
pub fn parse_order(input: &Value) -> Result<Order, String> {
    let symbol = to_text(&input["symbol"]).trim().to_uppercase();
    let side = to_text(&input["side"]).to_lowercase();
    let quantity = number(input, "quantity");
    let limit_price = number(input, "limitPrice");
    let tif = tif_of(input);
    if !ORDER_SYMBOL.is_match(&symbol) {
        return Err("Unknown symbol format.".into());
    }
    if side != "buy" && side != "sell" {
        return Err("Side must be buy or sell.".into());
    }
    if !is_int(quantity) || quantity <= 0.0 || quantity > 1_000_000.0 {
        return Err("Quantity must be a whole number of shares above zero.".into());
    }
    if !limit_price.is_finite() || limit_price <= 0.0 {
        return Err("Limit price must be above zero.".into());
    }
    if !TIFS.contains(&tif.as_str()) {
        return Err("Valid must be DAY or GTC.".into());
    }
    Ok(Order {
        kind: None,
        symbol,
        strategy: None,
        legs: None,
        side,
        quantity,
        limit_price: js_round(limit_price * 10_000.0) / 10_000.0,
        tif,
        reason: reason_of(input),
    })
}

/// Option strategies a proposal may use, with their legs as (action, right).
/// Each has a known maximum loss; selling options without cover (shares or
/// cash) isn't among them.
pub const OPTION_STRATEGIES: &[(&str, &str, &[(&str, &str)])] = &[
    ("long_call", "Buy call", &[("buy", "C")]),
    ("long_put", "Buy put", &[("buy", "P")]),
    ("bull_call_spread", "Bull call spread", &[("buy", "C"), ("sell", "C")]),
    ("bear_put_spread", "Bear put spread", &[("buy", "P"), ("sell", "P")]),
    ("cash_secured_put", "Cash-secured put", &[("sell", "P")]),
    ("covered_call", "Covered call", &[("sell", "C")]),
];

/// An option order.
pub fn parse_option_order(input: &Value) -> Result<Order, String> {
    let symbol = to_text(&input["symbol"]).trim().to_uppercase();
    let strategy = to_text(&input["strategy"]);
    let spec = OPTION_STRATEGIES.iter().find(|s| s.0 == strategy);
    let quantity = number(input, "quantity");
    let limit_price = number(input, "limitPrice");
    let tif = tif_of(input);
    if !ORDER_SYMBOL.is_match(&symbol) {
        return Err("Unknown symbol format.".into());
    }
    let Some((_, label, spec_legs)) = spec else { return Err("Unknown or unsupported option strategy.".into()) };
    let legs_in = input["legs"].as_array().filter(|l| l.len() == spec_legs.len()).ok_or_else(|| format!("{label} needs {} leg(s).", spec_legs.len()))?;
    let legs: Vec<Leg> = legs_in
        .iter()
        .map(|l| Leg { action: to_text(&l["action"]), right: to_text(&l["right"]), strike: number(l, "strike"), expiry: to_text(&l["expiry"]) })
        .collect();
    for (i, (action, right)) in spec_legs.iter().enumerate() {
        let l = &legs[i];
        if l.action != *action || l.right != *right {
            return Err(format!("{label}: leg {} must {action} a {}.", i + 1, if *right == "C" { "call" } else { "put" }));
        }
        if !(l.strike > 0.0) || l.expiry.len() != 8 || !l.expiry.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Each leg needs a strike and an expiry (YYYYMMDD).".into());
        }
    }
    if legs.len() == 2 {
        if legs[0].expiry != legs[1].expiry {
            return Err("Both legs must expire on the same day.".into());
        }
        let ok = if strategy == "bull_call_spread" { legs[1].strike > legs[0].strike } else { legs[1].strike < legs[0].strike };
        if !ok {
            return Err(format!("{label}: the strikes are the wrong way round."));
        }
    }
    if !is_int(quantity) || quantity <= 0.0 || quantity > 100.0 {
        return Err("Quantity must be 1 to 100 contracts.".into());
    }
    if !limit_price.is_finite() || limit_price <= 0.0 {
        return Err("Limit price must be above zero.".into());
    }
    if !TIFS.contains(&tif.as_str()) {
        return Err("Valid must be DAY or GTC.".into());
    }
    // A debit spread can never cost more than its width.
    if legs.len() == 2 && limit_price >= (legs[1].strike - legs[0].strike).abs() {
        return Err("The spread's price must be below its width.".into());
    }
    let side = if spec_legs.len() == 2 { "buy" } else { spec_legs[0].0 };
    Ok(Order {
        kind: Some("option".into()),
        symbol,
        strategy: Some(strategy),
        legs: Some(legs),
        side: side.into(),
        quantity,
        limit_price: js_round(limit_price * 100.0) / 100.0,
        tif,
        reason: reason_of(input),
    })
}

/// Either kind of order.
pub fn parse_any(input: &Value) -> Result<Order, String> {
    if input["kind"] == "option" {
        parse_option_order(input)
    } else {
        parse_order(input)
    }
}

/// The most the order can lose, and the money that changes hands, in the option's currency.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Risk {
    pub max_loss: f64,
    pub premium: f64,
    pub cash: f64,
}

pub fn option_risk(order: &Order, multiplier: f64) -> Risk {
    let per = order.limit_price * multiplier;
    let q = order.quantity;
    let strike = order.legs.as_ref().and_then(|l| l.first()).map(|l| l.strike).unwrap_or(0.0);
    match order.strategy.as_deref() {
        Some("cash_secured_put") => Risk { max_loss: (strike * multiplier - per) * q, premium: per * q, cash: strike * multiplier * q },
        Some("covered_call") => Risk { max_loss: 0.0, premium: per * q, cash: 0.0 },
        _ => Risk { max_loss: per * q, premium: per * q, cash: 0.0 },
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Check {
    pub id: String,
    pub ok: bool,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PriceRef {
    pub value: f64,
    pub currency: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TradeAccount {
    pub id: String,
    pub currency: Option<String>,
    pub rates: BTreeMap<String, f64>,
}

/// Everything the checks need to judge an order.
#[derive(Debug, Clone, PartialEq)]
pub struct Ctx {
    pub limits: Limits,
    pub account: Option<TradeAccount>,
    pub allowed: bool,
    /// Shares held in this stock.
    pub held: f64,
    pub sent_today: f64,
    pub now: i64,
    /// Stock orders: the last price.
    pub price: Option<PriceRef>,
    /// Option orders: (bid, ask) per leg from a fresh chain, when known.
    pub quotes: Option<Vec<Option<(f64, f64)>>>,
    pub quotes_at: i64,
    pub currency: Option<String>,
    pub multiplier: f64,
}

impl Ctx {
    pub fn new(limits: Limits) -> Self {
        Ctx { limits, account: None, allowed: false, held: 0.0, sent_today: 0.0, now: 0, price: None, quotes: None, quotes_at: 0, currency: None, multiplier: 100.0 }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CheckResult {
    pub ok: bool,
    pub checks: Vec<Check>,
    pub value: f64,
    pub currency: Option<String>,
    pub value_base: Option<f64>,
    pub base_currency: Option<String>,
    pub price_gap: Option<f64>,
    pub multiplier: Option<f64>,
    pub max_loss: Option<f64>,
    pub cash: Option<f64>,
}

impl CheckResult {
    pub fn problems(&self) -> Vec<String> {
        self.checks.iter().filter(|c| !c.ok).map(|c| c.text.clone()).collect()
    }
}

struct Checks(Vec<Check>);

impl Checks {
    fn add(&mut self, id: &str, ok: bool, text: String) {
        self.0.push(Check { id: id.into(), ok, text });
    }
}

fn common(checks: &mut Checks, order: &Order, ctx: &Ctx) {
    let l = &ctx.limits;
    checks.add("enabled", l.enabled, if l.enabled { "Order proposals are on".into() } else { "Order proposals are turned off in Settings".into() });
    let id = ctx.account.as_ref().map(|a| a.id.as_str()).filter(|id| !id.is_empty());
    let paper = is_paper_account(id);
    checks.add(
        "paper",
        paper,
        match id {
            Some(id) => format!("{id} is {}", if paper { "a paper account" } else { "a live account; only paper trading is allowed" }),
            None => "No IBKR account connected".into(),
        },
    );
    checks.add(
        "listed",
        ctx.allowed,
        if ctx.allowed { format!("{} is on your watchlist or in your portfolio", order.symbol) } else { format!("{} isn't on your watchlist or in your portfolio", order.symbol) },
    );
}

fn rate_to_base(currency: Option<&str>, account: Option<&TradeAccount>) -> (Option<f64>, Option<String>) {
    let base = account.and_then(|a| a.currency.clone());
    let rate = match (currency, base.as_deref()) {
        (Some(c), Some(b)) if c == b => Some(1.0),
        (Some(c), Some(_)) => account.and_then(|a| a.rates.get(c).copied()),
        _ => None,
    };
    (rate.filter(|r| r.is_finite() && *r > 0.0), base)
}

fn money(v: f64, base: &str) -> String {
    format!("{} {base}", fmt_grouped(v, 0, 0))
}

fn limit_checks(checks: &mut Checks, value_base: Option<f64>, currency: Option<&str>, base: Option<&str>, ctx: &Ctx, what: String) {
    match value_base {
        None => checks.add("value", false, format!("Can't convert {} to {}", currency.unwrap_or("the order's currency"), base.unwrap_or("the account currency"))),
        Some(v) => {
            let base = base.unwrap_or("");
            checks.add("value", v <= ctx.limits.max_order_value, format!("{what}, limit {} per order", money(ctx.limits.max_order_value, base)));
            checks.add(
                "day",
                ctx.sent_today + v <= ctx.limits.max_day_value,
                format!("Sent today {} + this order, limit {} per day", money(ctx.sent_today, base), money(ctx.limits.max_day_value, base)),
            );
        }
    }
}

/// Runs every check on a stock order. Returns the order's value and each
/// check's result, so the ticket can show why it may or may not be sent.
pub fn check_order(order: &Order, ctx: &Ctx) -> CheckResult {
    let mut checks = Checks(Vec::new());
    common(&mut checks, order, ctx);
    if order.side == "sell" {
        let ok = order.quantity <= ctx.held;
        let held = crate::util::js_num(ctx.held);
        checks.add("held", ok, if ok { format!("You hold {held} shares") } else { format!("You hold {held} shares; selling more would open a short position") });
    }
    let fresh = ctx.price.as_ref().filter(|p| p.value.is_finite() && ctx.now - p.updated_at <= PRICE_MAX_AGE_MS);
    let mut gap = None;
    match fresh {
        Some(p) => {
            let g = (order.limit_price - p.value) / p.value * 100.0;
            gap = Some(g);
            let ok = g.abs() <= ctx.limits.max_price_gap;
            let limit = if ok { String::new() } else { format!(" (at most ±{}%)", crate::util::js_num(ctx.limits.max_price_gap)) };
            checks.add("price", ok, format!("Limit is {}{}% from the last price {}{limit}", if g >= 0.0 { "+" } else { "" }, to_fixed(g, 2), to_fixed(p.value, 2)));
        }
        None => checks.add("price", false, "No recent price to compare the limit with".into()),
    }
    let currency = ctx.price.as_ref().and_then(|p| p.currency.clone());
    let value = order.quantity * order.limit_price;
    let (rate, base) = rate_to_base(currency.as_deref(), ctx.account.as_ref());
    let value_base = rate.map(|r| value * r);
    let what = format!("Order value {}", value_base.map(|v| money(v, base.as_deref().unwrap_or(""))).unwrap_or_default());
    limit_checks(&mut checks, value_base, currency.as_deref(), base.as_deref(), ctx, what);
    CheckResult {
        ok: checks.0.iter().all(|c| c.ok),
        checks: checks.0,
        value,
        currency,
        value_base,
        base_currency: base,
        price_gap: gap,
        multiplier: None,
        max_loss: None,
        cash: None,
    }
}

/// Checks for an option order.
pub fn check_option_order(order: &Order, ctx: &Ctx) -> CheckResult {
    let m = if ctx.multiplier > 0.0 { ctx.multiplier } else { 100.0 };
    let mut checks = Checks(Vec::new());
    common(&mut checks, order, ctx);
    if order.strategy.as_deref() == Some("covered_call") {
        let need = order.quantity * m;
        let (q, held, need_s) = (crate::util::js_num(order.quantity), crate::util::js_num(ctx.held), crate::util::js_num(need));
        let ok = ctx.held >= need;
        checks.add("held", ok, if ok { format!("You hold {held} shares to cover {q} call(s)") } else { format!("Covering {q} call(s) needs {need_s} shares; you hold {held}") });
    }
    // The limit must sit near the market: within 20% of the net midpoint, or 5 cents.
    let legs = order.legs.as_deref().unwrap_or(&[]);
    let quotes: Option<Vec<(f64, f64)>> = ctx
        .quotes
        .as_ref()
        .filter(|q| q.len() == legs.len())
        .and_then(|q| q.iter().map(|x| x.filter(|(b, a)| *b > 0.0 && *a > 0.0)).collect());
    match quotes.filter(|_| ctx.now - ctx.quotes_at <= 10 * 60_000) {
        Some(q) => {
            let mids: Vec<f64> = q.iter().map(|(b, a)| (b + a) / 2.0).collect();
            let net = if legs.len() == 2 { mids[0] - mids[1] } else { mids[0] };
            let ok = (order.limit_price - net).abs() <= (net.abs() * 0.2).max(0.05);
            checks.add(
                "price",
                ok,
                format!("Limit {} vs. market midpoint {}{}", to_fixed(order.limit_price, 2), to_fixed(net, 2), if ok { "" } else { " (too far from the market)" }),
            );
        }
        None => checks.add("price", false, "No recent option prices to compare the limit with; reload the chain".into()),
    }
    let risk = option_risk(order, m);
    let (rate, base) = rate_to_base(ctx.currency.as_deref(), ctx.account.as_ref());
    let loss_base = rate.map(|r| risk.max_loss * r);
    let what = match loss_base {
        Some(_) if order.strategy.as_deref() == Some("covered_call") => "No loss beyond the shares you hold".to_string(),
        Some(v) => format!("Most it can lose {}", money(v, base.as_deref().unwrap_or(""))),
        None => String::new(),
    };
    limit_checks(&mut checks, loss_base, ctx.currency.as_deref(), base.as_deref(), ctx, what);
    CheckResult {
        ok: checks.0.iter().all(|c| c.ok),
        checks: checks.0,
        value: risk.premium,
        currency: ctx.currency.clone(),
        value_base: loss_base,
        base_currency: base,
        price_gap: None,
        multiplier: Some(m),
        max_loss: Some(risk.max_loss),
        cash: Some(risk.cash),
    }
}

/// Either kind.
pub fn check_any(order: &Order, ctx: &Ctx) -> CheckResult {
    if order.is_option() {
        check_option_order(order, ctx)
    } else {
        check_order(order, ctx)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

    pub const NOW: i64 = 1_797_865_200_000; // 2026-12-21T15:00:00Z

    pub fn limits() -> Limits {
        Limits { enabled: true, ..DEFAULT_LIMITS }
    }

    pub fn ctx() -> Ctx {
        let mut c = Ctx::new(limits());
        c.account = Some(TradeAccount { id: "DU123456".into(), currency: Some("USD".into()), rates: [("CHF".to_string(), 1.12)].into() });
        c.price = Some(PriceRef { value: 230.0, currency: Some("USD".into()), updated_at: NOW - 1000 });
        c.held = 10.0;
        c.allowed = true;
        c.now = NOW;
        c
    }

    fn order(over: Value) -> Order {
        let mut input = json!({ "symbol": "AAPL", "side": "buy", "quantity": 4, "limitPrice": 229.5 });
        for (k, v) in over.as_object().unwrap() {
            input[k] = v.clone();
        }
        parse_order(&input).unwrap()
    }

    fn failing(r: CheckResult) -> Vec<String> {
        r.checks.into_iter().filter(|c| !c.ok).map(|c| c.id).collect()
    }

    #[test]
    fn paper_accounts() {
        assert!(is_paper_account(Some("DU1234567")));
        assert!(is_paper_account(Some("DF12")));
        assert!(is_paper_account(Some("D123")));
        assert!(is_paper_account(Some("DEMO")));
        assert!(!is_paper_account(Some("U1234567")));
        assert!(!is_paper_account(Some("DU")));
        assert!(!is_paper_account(None));
    }

    #[test]
    fn orders_are_parsed_strictly() {
        let o = order(json!({}));
        assert_eq!((o.symbol.as_str(), o.side.as_str(), o.quantity, o.limit_price, o.tif.as_str(), o.reason.as_str()), ("AAPL", "buy", 4.0, 229.5, "DAY", ""));
        let err = |v: Value| parse_order(&v).unwrap_err();
        assert!(err(json!({ "symbol": "AAPL", "side": "short", "quantity": 1, "limitPrice": 1 })).contains("buy or sell"));
        assert!(err(json!({ "symbol": "AAPL", "side": "buy", "quantity": 1.5, "limitPrice": 1 })).contains("whole number"));
        assert!(err(json!({ "symbol": "AAPL", "side": "buy", "quantity": 1, "limitPrice": -1 })).contains("above zero"));
        assert!(err(json!({ "symbol": "AAPL; DROP", "side": "buy", "quantity": 1, "limitPrice": 1 })).contains("symbol"));
        assert!(err(json!({ "symbol": "AAPL", "side": "buy", "quantity": 1, "limitPrice": 1, "tif": "IOC" })).contains("DAY or GTC"));
        assert!(err(json!({ "symbol": "AAPL", "side": "buy", "limitPrice": 1 })).contains("whole number"));
        assert_eq!(parse_order(&json!({ "symbol": " aapl ", "side": "BUY", "quantity": "3", "limitPrice": "1.23456" })).unwrap().limit_price, 1.2346);
    }

    #[test]
    fn a_sound_paper_order_passes_and_each_limit_can_stop_it() {
        assert!(check_order(&order(json!({})), &ctx()).ok);
        let mut c = ctx();
        c.limits.enabled = false;
        assert_eq!(failing(check_order(&order(json!({})), &c)), ["enabled"]);
        let mut c = ctx();
        c.account = Some(TradeAccount { id: "U999".into(), currency: Some("USD".into()), rates: BTreeMap::new() });
        assert_eq!(failing(check_order(&order(json!({})), &c)), ["paper"]);
        let mut c = ctx();
        c.allowed = false;
        assert_eq!(failing(check_order(&order(json!({})), &c)), ["listed"]);
        let mut c = ctx();
        c.held = 2.0;
        assert_eq!(failing(check_order(&order(json!({ "side": "sell", "quantity": 3 })), &c)), ["held"], "no short selling");
        assert_eq!(failing(check_order(&order(json!({ "limitPrice": 250 })), &ctx())), ["price"], "limit too far");
        let mut c = ctx();
        c.price = Some(PriceRef { value: 230.0, currency: Some("USD".into()), updated_at: NOW - 3_600_000 });
        assert_eq!(failing(check_order(&order(json!({})), &c)), ["price"], "stale price");
        assert_eq!(failing(check_order(&order(json!({ "quantity": 5 })), &ctx())), ["value"], "1147.50 USD > 1000");
        let mut c = ctx();
        c.sent_today = 4500.0;
        assert_eq!(failing(check_order(&order(json!({})), &c)), ["day"]);
        let mut c = ctx();
        c.price = Some(PriceRef { value: 230.0, currency: Some("JPY".into()), updated_at: NOW });
        assert_eq!(failing(check_order(&order(json!({})), &c)), ["value"], "no rate");
        let texts: Vec<String> = check_order(&order(json!({})), &ctx()).checks.into_iter().map(|c| c.text).collect();
        assert_eq!(texts[3], "Limit is -0.22% from the last price 230.00");
        assert_eq!(texts[4], "Order value 918 USD, limit 1,000 USD per order");
    }

    #[test]
    fn order_value_converts_to_the_base_currency() {
        let mut c = ctx();
        c.price = Some(PriceRef { value: 80.2, currency: Some("CHF".into()), updated_at: NOW });
        let r = check_order(&order(json!({ "symbol": "SIX:NESN", "limitPrice": 80 })), &c);
        assert_eq!(r.value, 320.0);
        assert!((r.value_base.unwrap() - 358.4).abs() < 1e-9);
    }

    #[test]
    fn limits_from_settings_are_cleaned() {
        let l = normalize_limits(&json!({ "maxOrderValue": "2500", "maxDayValue": -1, "maxPriceGap": 50, "enabled": true }), &DEFAULT_LIMITS);
        assert_eq!(l, Limits { enabled: true, max_order_value: 2500.0, max_day_value: 5000.0, max_price_gap: 20.0 });
        assert_eq!(limits_from(&Value::Null), DEFAULT_LIMITS);
    }

    pub fn spread(over: Value) -> Value {
        let mut s = json!({
            "kind": "option", "symbol": "AAPL", "strategy": "bull_call_spread", "quantity": 2, "limitPrice": 3.4, "tif": "DAY",
            "legs": [{ "action": "buy", "right": "C", "strike": 230, "expiry": "20270115" }, { "action": "sell", "right": "C", "strike": 240, "expiry": "20270115" }],
        });
        for (k, v) in over.as_object().unwrap() {
            s[k] = v.clone();
        }
        s
    }

    pub fn opt_ctx() -> Ctx {
        let mut c = Ctx::new(limits());
        c.account = Some(TradeAccount { id: "DU1".into(), currency: Some("USD".into()), rates: BTreeMap::new() });
        c.quotes = Some(vec![Some((6.0, 6.2)), Some((2.7, 2.9))]);
        c.quotes_at = NOW - 1000;
        c.currency = Some("USD".into());
        c.allowed = true;
        c.now = NOW;
        c
    }

    #[test]
    fn option_orders_only_known_risk_legs_right_way_round() {
        assert_eq!(parse_option_order(&spread(json!({}))).unwrap().side, "buy");
        let err = |v: Value| parse_option_order(&v).unwrap_err();
        assert!(err(spread(json!({ "strategy": "naked_call" }))).contains("unsupported"));
        let legs = spread(json!({}))["legs"].clone();
        assert!(err(spread(json!({ "legs": [legs[1], legs[0]] }))).contains("leg 1 must buy"));
        let mut low = legs[1].clone();
        low["strike"] = json!(220);
        assert!(err(spread(json!({ "legs": [legs[0], low] }))).contains("wrong way round"));
        let mut later = legs[1].clone();
        later["expiry"] = json!("20270220");
        assert!(err(spread(json!({ "legs": [legs[0], later] }))).contains("same day"));
        assert!(err(spread(json!({ "limitPrice": 10 }))).contains("below its width"));
        assert!(err(spread(json!({ "quantity": 0.5 }))).contains("1 to 100"));
        assert!(err(spread(json!({ "strategy": "cash_secured_put", "legs": [{ "action": "sell", "right": "C", "strike": 200, "expiry": "20270115" }] }))).contains("sell a put"));
    }

    #[test]
    fn option_risk_and_checks() {
        let o = parse_option_order(&spread(json!({}))).unwrap();
        assert_eq!(option_risk(&o, 100.0), Risk { max_loss: 680.0, premium: 680.0, cash: 0.0 });
        let csp = parse_option_order(&json!({ "kind": "option", "symbol": "AAPL", "strategy": "cash_secured_put", "quantity": 1, "limitPrice": 2.5,
            "legs": [{ "action": "sell", "right": "P", "strike": 220, "expiry": "20270115" }] })).unwrap();
        assert_eq!(option_risk(&csp, 100.0), Risk { max_loss: 21750.0, premium: 250.0, cash: 22000.0 });
        let r = check_option_order(&o, &opt_ctx());
        assert!(r.ok, "{:?}", r.problems());
        assert_eq!(r.value_base, Some(680.0));
        let mut c = opt_ctx();
        c.quotes = Some(vec![Some((4.0, 4.2)), Some((2.7, 2.9))]);
        assert_eq!(failing(check_option_order(&o, &c)), ["price"]);
        let mut c = opt_ctx();
        c.quotes_at = NOW - 3_600_000;
        assert_eq!(failing(check_option_order(&o, &c)), ["price"]);
        let mut c = opt_ctx();
        c.quotes = Some(vec![Some((2.4, 2.6))]);
        assert_eq!(failing(check_option_order(&csp, &c)), ["value", "day"]);
        let cc = parse_option_order(&json!({ "kind": "option", "symbol": "AAPL", "strategy": "covered_call", "quantity": 2, "limitPrice": 1.5,
            "legs": [{ "action": "sell", "right": "C", "strike": 240, "expiry": "20270115" }] })).unwrap();
        let mut c = opt_ctx();
        c.quotes = Some(vec![Some((1.4, 1.6))]);
        c.held = 150.0;
        assert_eq!(failing(check_option_order(&cc, &c)), ["held"]);
        c.held = 200.0;
        assert!(check_option_order(&cc, &c).ok);
    }
}
