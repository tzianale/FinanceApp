//! Offline feed with simulated prices, for demo mode. Behaves like the real
//! feed, so the rest of the app can't tell the difference.

use super::{Caps, Core, Feed, FeedEvent, SearchResult};
use crate::activity::{Activity, OrderRow, TradeRow};
use crate::history::{demo_bars, Bar};
use crate::options::{black_scholes, chain_summary, future_expirations, strikes_near, time_to_expiry, Chain, ChainTotals, OptionQuote};
use crate::portfolio::{Account, RawPosition};
use crate::scanner::ScanRow;
use crate::sessions::parse_trading_hours;
use crate::symbol::{currency_of, local_ticker, market_name};
use crate::trading::proposals::OrderRequest;
use crate::tz::parts_in;
use crate::util::{js_round, now_ms, utc_ms, DAY, HOUR};
use async_trait::async_trait;
use chrono::{Datelike, Duration as ChronoDuration, NaiveDate};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

const FLUSH_MS: u64 = 1500;

/// Typical implied volatility per demo stock.
fn demo_iv(symbol: &str) -> Option<f64> {
    Some(match symbol {
        "AAPL" => 0.24,
        "MSFT" => 0.22,
        "NVDA" => 0.48,
        "TSLA" => 0.55,
        "AMZN" => 0.3,
        "GOOGL" => 0.27,
        "META" => 0.33,
        "SIX:NESN" => 0.17,
        "SIX:ROG" => 0.2,
        "SIX:UBSG" => 0.28,
        _ => return None,
    })
}

/// Rough starting points so the demo looks plausible. Not real quotes.
const SEED_PRICES: &[(&str, f64)] = &[
    ("AAPL", 230.0), ("MSFT", 420.0), ("NVDA", 130.0), ("TSLA", 250.0), ("AMZN", 190.0), ("GOOGL", 170.0), ("META", 560.0),
    ("SIX:NESN", 80.0), ("SIX:ROG", 260.0), ("SIX:UBSG", 27.0),
    ("AMD", 145.0), ("NFLX", 880.0), ("JPM", 245.0), ("KO", 63.0), ("SIX:NOVN", 92.0), ("SIX:ZURN", 545.0), ("SIX:ABBN", 48.0), ("SIX:LOGN", 74.0),
    ("LSE:VOD", 0.7), ("LSE:HSBA", 8.9), ("LSE:SHEL", 26.0), ("XETRA:SAP", 255.0), ("XETRA:SIE", 190.0), ("XETRA:BMW", 78.0),
    ("AMS:ASML", 680.0), ("TSE:7203", 2750.0), ("TSE:6758", 3400.0),
];

/// Names the demo search knows, as IBKR would return them.
const COMPANIES: &[(&str, &str)] = &[
    ("AAPL", "Apple Inc"), ("MSFT", "Microsoft Corp"), ("NVDA", "NVIDIA Corp"), ("TSLA", "Tesla Inc"),
    ("AMZN", "Amazon.com Inc"), ("GOOGL", "Alphabet Inc-Cl A"), ("META", "Meta Platforms Inc-Class A"),
    ("SIX:NESN", "Nestle SA-Reg"), ("SIX:ROG", "Roche Holding AG-Genusschein"), ("SIX:UBSG", "UBS Group AG-Reg"),
    ("SIX:NOVN", "Novartis AG-Reg"), ("LSE:VOD", "Vodafone Group PLC"), ("XETRA:SAP", "SAP SE"),
    ("AMS:ASML", "ASML Holding NV"), ("TSE:7203", "Toyota Motor Corp"),
    ("AMD", "Advanced Micro Devices"), ("NFLX", "Netflix Inc"), ("JPM", "JPMorgan Chase & Co"), ("KO", "Coca-Cola Co"),
    ("SIX:ZURN", "Zurich Insurance Group AG"), ("SIX:ABBN", "ABB Ltd-Reg"), ("SIX:LOGN", "Logitech International-Reg"),
    ("LSE:HSBA", "HSBC Holdings PLC"), ("LSE:SHEL", "Shell PLC"), ("XETRA:SIE", "Siemens AG-Reg"), ("XETRA:BMW", "Bayerische Motoren Werke AG"),
    ("TSE:6758", "Sony Group Corp"),
];

const INDUSTRIES: &[(&str, &str)] = &[
    ("AAPL", "Technology"), ("MSFT", "Technology"), ("NVDA", "Technology"), ("TSLA", "Consumer, Cyclical"),
    ("SIX:NESN", "Consumer, Non-cyclical"), ("SIX:ROG", "Consumer, Non-cyclical"), ("SIX:UBSG", "Financial"),
];

/// A made-up account for the Portfolio page: (symbol, quantity, average cost).
const POSITIONS: &[(&str, f64, f64)] = &[("AAPL", 25.0, 182.4), ("NVDA", 40.0, 96.1), ("MSFT", 10.0, 431.0), ("SIX:NESN", 60.0, 88.5), ("SIX:UBSG", 150.0, 21.8)];

/// Made-up recent trades: (symbol, side, shares, price, hours ago, commission, realized P/L).
const TRADES: &[(&str, &str, f64, f64, f64, f64, Option<f64>)] = &[
    ("NVDA", "buy", 10.0, 127.85, 1.5, 1.0, None),
    ("SIX:UBSG", "sell", 50.0, 26.9, 4.0, 5.0, Some(252.5)),
    ("AAPL", "buy", 5.0, 226.1, 27.0, 1.0, None),
];

/// Made-up resting orders: (symbol, side, quantity, type, limit, stop, tif, status).
const ORDERS: &[(&str, &str, f64, &str, Option<f64>, Option<f64>, &str, &str)] = &[
    ("AAPL", "buy", 5.0, "LMT", Some(215.0), None, "GTC", "Submitted"),
    ("NVDA", "sell", 20.0, "STP", None, Some(112.0), "GTC", "Submitted"),
    ("SIX:NESN", "sell", 30.0, "LMT", Some(92.0), None, "DAY", "PreSubmitted"),
];

const CHF_IN_USD: f64 = 1.12;

fn lookup<T: Copy>(table: &[(&str, T)], key: &str) -> Option<T> {
    table.iter().find(|x| x.0 == key).map(|x| x.1)
}

pub fn seed_price(symbol: &str) -> Option<f64> {
    lookup(SEED_PRICES, symbol)
}

/// Regular sessions for the demo's markets, written the way IBKR sends liquid hours.
fn demo_hours(symbol: &str, now: i64) -> Value {
    let (zone, open, close) = match symbol.split_once(':').map(|x| x.0) {
        None => ("America/New_York", "0930", "1600"),
        Some("SIX") => ("Europe/Zurich", "0900", "1730"),
        _ => return Value::Null,
    };
    let mut days: Vec<String> = Vec::new();
    for i in -1..8 {
        let Some(p) = parts_in(zone, now + i * DAY) else { continue };
        if p.weekend {
            continue;
        }
        let ymd = format!("{:04}{:02}{:02}", p.y, p.m, p.d);
        if !days.iter().any(|d| d.starts_with(&ymd)) {
            days.push(format!("{ymd}:{open}-{ymd}:{close}"));
        }
    }
    parse_trading_hours(&days.join(";"), zone).map(|h| serde_json::to_value(h).unwrap()).unwrap_or(Value::Null)
}

/// Weekly Fridays for six weeks, then the third Friday of the next six months.
/// Christmas and New Year's Day expiries move to the Thursday before, as on the exchanges.
fn demo_expirations(now: i64) -> Vec<String> {
    let day = |d: NaiveDate| {
        let d = if (d.month() == 12 && d.day() == 25) || (d.month() == 1 && d.day() == 1) { d - ChronoDuration::days(1) } else { d };
        d.format("%Y%m%d").to_string()
    };
    let today = chrono::DateTime::from_timestamp_millis(now).unwrap().date_naive();
    let ahead = (5 - today.weekday().num_days_from_sunday() as i64 + 7) % 7;
    let mut friday = today + ChronoDuration::days(if ahead == 0 { 7 } else { ahead });
    let mut fridays = Vec::new();
    for _ in 0..6 {
        fridays.push(day(friday));
        friday += ChronoDuration::days(7);
    }
    for m in 1..=6 {
        let months = today.year() * 12 + today.month0() as i32 + m;
        let first = NaiveDate::from_ymd_opt(months.div_euclid(12), months.rem_euclid(12) as u32 + 1, 1).unwrap();
        let to_friday = (5 - first.weekday().num_days_from_sunday() as i64 + 7) % 7;
        fridays.push(day(first + ChronoDuration::days(to_friday + 14)));
    }
    future_expirations(&fridays, now)
}

/// A made-up option chain priced with Black-Scholes, with a volatility smile.
pub fn demo_chain(symbol: &str, price: f64, expiry: Option<&str>, now: i64) -> Result<Chain, String> {
    let expirations = demo_expirations(now);
    let chosen = match expiry {
        Some(e) if expirations.iter().any(|x| x == e) => e.to_string(),
        _ => expirations.first().cloned().ok_or("No expirations.")?,
    };
    let step = if price < 25.0 { 0.5 } else if price < 100.0 { 1.0 } else if price < 250.0 { 2.5 } else { 5.0 };
    let mut all = Vec::new();
    let mut k = (price * 0.6 / step).floor() * step;
    while k <= price * 1.4 {
        all.push(js_round(k * 100.0) / 100.0);
        k += step;
    }
    let strikes = strikes_near(&all, price, 20, 0.2);
    let (years, days) = time_to_expiry(&chosen, now).unwrap_or((0.0, 0));
    let base_iv = demo_iv(symbol).unwrap_or(0.3);
    let mut seed: i64 = format!("{symbol}{chosen}").encode_utf16().fold(7, |s, ch| (s * 31 + ch as i64) % 2147483647);
    let mut rand = || {
        seed = (seed * 16807) % 2147483647;
        seed as f64 / 2147483647.0
    };
    let r2 = |v: f64| js_round(v * 100.0) / 100.0;
    let mut contracts = Vec::new();
    for strike in strikes {
        let m = (strike / price).ln();
        let iv = base_iv * (1.0 + 1.6 * m * m - 0.35 * m) * (1.0 + 0.15 / (days.max(1) as f64).sqrt());
        for right in ["C", "P"] {
            let g = black_scholes(price, strike, years, iv, 0.04, right);
            let fair = g.price.max(0.01);
            let half = (fair * 0.02 + 0.02).max(0.01);
            let activity = (-m.abs() * 14.0).exp() * if right == "C" { 1.0 } else { 0.75 } * if days < 10 { 1.6 } else { 1.0 };
            let volume = js_round(activity * (400.0 + rand() * 4000.0));
            let last = r2(fair * (1.0 + (rand() - 0.5) * 0.04));
            let open_interest = js_round(volume * (2.0 + rand() * 9.0) + rand() * 300.0);
            contracts.push(OptionQuote {
                strike,
                right: right.into(),
                bid: Some(r2(fair - half).max(0.01)),
                ask: Some(r2(fair + half)),
                last: Some(last),
                model: Some(fair),
                volume: Some(volume),
                open_interest: Some(open_interest),
                iv: Some(iv),
                delta: Some(g.delta),
                gamma: Some(g.gamma),
                vega: Some(g.vega),
                theta: Some(g.theta),
            });
        }
    }
    let sum = chain_summary(&contracts);
    Ok(Chain {
        symbol: symbol.into(),
        currency: currency_of(symbol).into(),
        price,
        multiplier: 100.0,
        expirations,
        expiry: chosen,
        delayed: false,
        contracts,
        totals: ChainTotals {
            call_volume: Some(js_round(sum.call_volume * 3.2)),
            put_volume: Some(js_round(sum.put_volume * 3.2)),
            call_open_interest: Some(js_round(sum.call_open_interest * 4.0)),
            put_open_interest: Some(js_round(sum.put_open_interest * 4.0)),
        },
        implied_volatility: Some(base_iv),
        historical_volatility: Some(base_iv * 0.86),
        at: now,
    })
}

struct DemoOrder {
    symbol: String,
    side: String,
    quantity: f64,
    limit_price: f64,
    tif: String,
    status: &'static str,
    at: tokio::time::Instant,
}

/// A made-up fill: (symbol, side, shares, price, time, commission, realized P/L).
type Fill = (String, &'static str, f64, f64, i64, f64, Option<f64>);

#[derive(Default)]
struct State {
    prices: HashMap<String, f64>,
    prev_closes: HashMap<String, f64>,
    next_order_id: i64,
    orders: BTreeMap<i64, DemoOrder>,
    filled: Vec<Fill>,
    demo_fill: Option<Fill>,
    activity_start: Option<i64>,
}

impl State {
    fn prev_close(&mut self, symbol: &str) -> f64 {
        if let Some(p) = self.prev_closes.get(symbol) {
            return *p;
        }
        let seed = seed_price(symbol).unwrap_or_else(|| 20.0 + rand::random::<f64>() * 180.0);
        let p = seed * (1.0 + (rand::random::<f64>() - 0.5) * 0.03);
        self.prev_closes.insert(symbol.to_string(), p);
        p
    }

    fn price(&mut self, symbol: &str) -> f64 {
        if let Some(p) = self.prices.get(symbol) {
            return *p;
        }
        let p = seed_price(symbol).unwrap_or_else(|| self.prev_close(symbol));
        self.prices.insert(symbol.to_string(), p);
        p
    }
}

pub struct DemoFeed {
    core: Core,
    me: Weak<DemoFeed>,
    state: Mutex<State>,
}

impl DemoFeed {
    pub fn new(tx: UnboundedSender<FeedEvent>, symbols: &[String]) -> Arc<Self> {
        Arc::new_cyclic(|me| DemoFeed { core: Core::new(tx, symbols), me: me.clone(), state: Mutex::new(State { next_order_id: 100, ..Default::default() }) })
    }

    fn send_reference(&self, symbol: &str) {
        let p = self.state.lock().unwrap().prev_close(symbol);
        self.core.reference(symbol, p);
    }

    /// Small random walk, about ±0.4% per tick, for the watchlist and the positions.
    fn tick(&self) {
        let mut tracked = self.core.symbols();
        for (s, _, _) in POSITIONS {
            if !tracked.iter().any(|x| x == s) {
                tracked.push(s.to_string());
            }
        }
        let now = now_ms();
        let trades: Vec<crate::stock::Trade> = {
            let mut st = self.state.lock().unwrap();
            tracked
                .iter()
                .map(|symbol| {
                    let price = (st.price(symbol) * (1.0 + (rand::random::<f64>() - 0.5) * 0.008)).max(0.01);
                    st.prices.insert(symbol.clone(), price);
                    crate::stock::Trade { symbol: symbol.clone(), price, time: now, currency: Some(currency_of(symbol).into()), delayed: false, is_close: false }
                })
                .collect()
        };
        for t in trades {
            self.core.push(t);
        }
        self.match_orders();
    }

    fn flush(&self) {
        self.core.flush_trades();
        self.emit_details();
        self.emit_account();
        self.emit_portfolio();
        self.emit_activity();
    }

    fn emit_details(&self) {
        let now = now_ms();
        let mut details = Map::new();
        let mut st = self.state.lock().unwrap();
        for symbol in self.core.symbols() {
            let price = st.price(&symbol);
            let prev = st.prev_close(&symbol);
            let seed = seed_price(&symbol).unwrap_or(price);
            let company = lookup(COMPANIES, &symbol).map(|name| json!({ "name": name, "industry": lookup(INDUSTRIES, &symbol), "category": null }));
            let dividends = if symbol == "AAPL" { json!({ "past12": 1.0, "next12": 1.04, "nextDate": utc_ms(2027, 2, 12, 12), "nextAmount": 0.26 }) } else { Value::Null };
            details.insert(
                symbol.clone(),
                json!({
                    "bid": price * 0.9997, "ask": price * 1.0003, "dayOpen": prev * 1.002,
                    "dayHigh": price.max(prev) * 1.006, "dayLow": price.min(prev) * 0.994,
                    "high52": seed * 1.32, "low52": seed * 0.74,
                    "hours": demo_hours(&symbol, now), "company": company, "dividends": dividends,
                }),
            );
        }
        drop(st);
        self.core.emit(FeedEvent::Details(details));
    }

    /// The account's base currency is USD; the Swiss positions convert at a fixed demo rate.
    fn emit_account(&self) {
        let mut st = self.state.lock().unwrap();
        let usd = |symbol: &str, amount: f64| amount * if currency_of(symbol) == "CHF" { CHF_IN_USD } else { 1.0 };
        let (mut value, mut daily) = (0.0, 0.0);
        for (s, q, _) in POSITIONS {
            let (p, c) = (st.price(s), st.prev_close(s));
            value += usd(s, p * q);
            daily += usd(s, (p - c) * q);
        }
        drop(st);
        self.core.emit(FeedEvent::Account(vec![Account {
            id: "DEMO".into(),
            currency: Some("USD".into()),
            net_liquidation: Some(value + 8420.15),
            cash: Some(8420.15),
            cash_by_currency: Some([("USD".to_string(), 5210.15), ("CHF".to_string(), 3210.0 / CHF_IN_USD)].into()),
            rates: Some([("CHF".to_string(), CHF_IN_USD)].into()),
            buying_power: Some(33680.6),
            available_funds: Some(8420.15),
            gross_position_value: Some(value),
            excess_liquidity: Some(8420.15),
            daily_pnl: Some(daily),
            unrealized_pnl: None,
            realized_pnl: Some(0.0),
        }]));
    }

    fn emit_portfolio(&self) {
        let mut st = self.state.lock().unwrap();
        let positions = POSITIONS
            .iter()
            .map(|(s, q, cost)| {
                let (p, c) = (st.price(s), st.prev_close(s));
                RawPosition {
                    key: format!("DEMO|{s}"),
                    account: "DEMO".into(),
                    con_id: None,
                    symbol: local_ticker(s).into(),
                    sec_type: "STK".into(),
                    currency: currency_of(s).into(),
                    quantity: *q,
                    avg_cost: *cost,
                    multiplier: 1.0,
                    price: Some(p),
                    delayed: false,
                    daily_pnl: Some((p - c) * q),
                    pnl_value: Some(p * q),
                    industry: lookup(INDUSTRIES, s).map(String::from),
                    name: lookup(COMPANIES, s).map(String::from),
                }
            })
            .collect();
        drop(st);
        self.core.emit(FeedEvent::Portfolio(positions));
    }

    fn emit_activity(&self) {
        let now = now_ms();
        let mut st = self.state.lock().unwrap();
        let start = *st.activity_start.get_or_insert(now);
        // One made-up fill 45 seconds in, so the fill notification can be seen.
        if st.demo_fill.is_none() && now - start > 45_000 {
            let price = st.price("SIX:NESN");
            st.demo_fill = Some(("SIX:NESN".into(), "buy", 15.0, price, now, 5.0, None));
        }
        let made_up = TRADES.iter().map(|(s, side, shares, price, hours, commission, realized)| {
            (s.to_string(), *side, *shares, *price, start - (hours * HOUR as f64) as i64, *commission, *realized, Some(*hours))
        });
        let fills = st.filled.iter().chain(st.demo_fill.iter()).map(|(s, side, shares, price, at, c, r)| (s.clone(), *side, *shares, *price, *at, *c, *r, None));
        let trades: Vec<TradeRow> = fills
            .chain(made_up)
            .map(|(symbol, side, shares, price, time, commission, realized, hours)| TradeRow {
                key: format!("demo-trade-{symbol}-{}", hours.map(crate::util::js_num).unwrap_or_else(|| time.to_string())),
                account: "DEMO".into(),
                symbol: local_ticker(&symbol).into(),
                sec_type: "STK".into(),
                currency: currency_of(&symbol).into(),
                side: side.into(),
                shares,
                time: Some(time),
                commission: Some(commission),
                commission_currency: Some(currency_of(&symbol).into()),
                realized_pnl: realized,
                fills: 1,
                price: Some(price),
            })
            .collect();
        let row = |key: String, symbol: &str, side: &str, quantity: f64, order_type: &str, limit: Option<f64>, stop: Option<f64>, tif: &str, status: &str| OrderRow {
            key,
            account: "DEMO".into(),
            symbol: local_ticker(symbol).into(),
            sec_type: "STK".into(),
            currency: currency_of(symbol).into(),
            side: side.into(),
            quantity,
            filled: 0.0,
            order_type: order_type.into(),
            limit,
            stop,
            tif: tif.into(),
            status: status.into(),
        };
        let mut orders: Vec<OrderRow> = st
            .orders
            .iter()
            .filter(|(_, o)| o.status == "Submitted")
            .map(|(id, o)| row(format!("demo-sent-{id}"), &o.symbol, &o.side, o.quantity, "LMT", Some(o.limit_price), None, &o.tif, "Submitted"))
            .collect();
        orders.extend(ORDERS.iter().enumerate().map(|(i, (s, side, q, t, l, stop, tif, status))| row(format!("demo-order-{i}"), s, side, *q, t, *l, *stop, tif, status)));
        drop(st);
        self.core.emit(FeedEvent::Activity(Activity { trades, orders }));
    }

    /// Like an exchange, a working order fills once the price reaches its limit; checked on every tick.
    fn match_orders(&self) {
        let now = now_ms();
        let mut fills = Vec::new();
        {
            let mut st = self.state.lock().unwrap();
            let ids: Vec<i64> = st.orders.iter().filter(|(_, o)| o.status == "Submitted" && o.at.elapsed() >= Duration::from_millis(2000)).map(|(id, _)| *id).collect();
            for id in ids {
                let symbol = st.orders[&id].symbol.clone();
                let price = st.price(&symbol);
                let o = st.orders.get_mut(&id).unwrap();
                if if o.side == "buy" { o.limit_price < price } else { o.limit_price > price } {
                    continue;
                }
                o.status = "Filled";
                let (side, quantity) = (if o.side == "sell" { "sell" } else { "buy" }, o.quantity);
                st.filled.insert(0, (symbol, side, quantity, price, now, 1.0, None));
                fills.push((id, quantity, price));
            }
        }
        for (order_id, filled, avg_price) in &fills {
            self.core.emit(FeedEvent::OrderStatus { order_id: *order_id, status: "Filled".into(), filled: *filled, avg_price: *avg_price });
        }
        if !fills.is_empty() {
            self.emit_activity();
        }
    }

    /// Runs `f` after `ms`, unless the feed closes first.
    fn later(&self, ms: u64, f: impl FnOnce(&DemoFeed) + Send + 'static) {
        let me = self.me.clone();
        self.core.keep(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            if let Some(feed) = me.upgrade() {
                f(&feed);
            }
        }));
    }

    fn status_event(&self, order_id: i64, status: &str, filled: f64, avg_price: f64) {
        self.core.emit(FeedEvent::OrderStatus { order_id, status: status.into(), filled, avg_price });
    }
}

#[async_trait]
impl Feed for DemoFeed {
    fn caps(&self) -> Caps {
        Caps { portfolio: true, history: true, scanner: true, options: true, orders: true, activity: true }
    }

    fn connect(&self) {
        self.core.set_status("demo");
        for s in self.core.symbols() {
            self.send_reference(&s);
        }
        self.tick();
        self.flush();
        let me = self.me.clone();
        self.core.keep(tokio::spawn(async move {
            let mut every = tokio::time::interval(Duration::from_millis(FLUSH_MS));
            every.tick().await;
            loop {
                every.tick().await;
                let Some(feed) = me.upgrade() else { return };
                feed.tick();
                feed.flush();
            }
        }));
    }

    fn subscribe(&self, symbol: &str) {
        if self.core.add(symbol) {
            self.send_reference(symbol);
        }
    }

    fn unsubscribe(&self, symbol: &str) {
        if self.core.remove(symbol) {
            self.state.lock().unwrap().prices.remove(symbol);
        }
    }

    fn close(&self) {
        self.core.close();
    }

    async fn search_symbols(&self, query: &str) -> Result<Vec<SearchResult>, String> {
        let q = query.trim().to_lowercase();
        Ok(COMPANIES
            .iter()
            .filter(|(s, name)| local_ticker(s).to_lowercase().starts_with(&q) || name.to_lowercase().contains(&q))
            .map(|(s, name)| SearchResult { symbol: s.to_string(), ticker: local_ticker(s).into(), name: name.to_string(), market: market_name(s, None), currency: currency_of(s).into() })
            .collect())
    }

    async fn get_history(&self, symbol: &str, range: &str) -> Result<Vec<Bar>, String> {
        let price = self.state.lock().unwrap().price(symbol);
        Ok(demo_bars(symbol, range, price, now_ms()))
    }

    /// A made-up scan from the demo's companies, with simulated changes.
    async fn scan(&self, kind: &str, market: &str) -> Result<Vec<ScanRow>, String> {
        tokio::time::sleep(Duration::from_millis(600)).await; // feel like a real request
        let mut rows: Vec<(ScanRow, f64)> = {
            let mut st = self.state.lock().unwrap();
            COMPANIES
                .iter()
                .filter(|(s, _)| if market == "US" { !s.contains(':') } else { s.starts_with(&format!("{market}:")) })
                .map(|(s, name)| {
                    // Stocks the demo doesn't tick yet get a day's move of up to ±4%.
                    if !st.prices.contains_key(*s) {
                        let p = st.prev_close(s) * (1.0 + (rand::random::<f64>() - 0.5) * 0.08);
                        st.prices.insert(s.to_string(), p);
                    }
                    let (price, close) = (st.price(s), st.prev_close(s));
                    let row = ScanRow {
                        rank: 0,
                        symbol: Some(s.to_string()),
                        name: Some(name.to_string()),
                        currency: currency_of(s).into(),
                        price: Some(price),
                        change: Some((price - close) / close * 100.0),
                        delayed: false,
                    };
                    (row, rand::random::<f64>())
                })
                .collect()
        };
        match kind {
            "gainers" => rows.sort_by(|a, b| b.0.change.unwrap().total_cmp(&a.0.change.unwrap())),
            "losers" => rows.sort_by(|a, b| a.0.change.unwrap().total_cmp(&b.0.change.unwrap())),
            _ => rows.sort_by(|a, b| b.1.total_cmp(&a.1)),
        }
        Ok(rows.into_iter().enumerate().map(|(i, (mut r, _))| {
            r.rank = i as u32 + 1;
            r
        }).collect())
    }

    async fn get_option_chain(&self, symbol: &str, expiry: Option<String>, _known: Option<f64>) -> Result<Chain, String> {
        let price = self.state.lock().unwrap().prices.get(symbol).copied().or_else(|| seed_price(symbol));
        let Some(price) = price else { return Err("No options found for this symbol in the demo. Try AAPL, NVDA or SIX:NESN.".into()) };
        let chain = demo_chain(symbol, price, expiry.as_deref(), now_ms())?;
        tokio::time::sleep(Duration::from_millis(400)).await;
        Ok(chain)
    }

    /// Simulated paper trading: the order works at once and fills two seconds
    /// later if its limit reaches the price, at the price.
    async fn submit_order(&self, o: OrderRequest) -> Result<i64, String> {
        let order_id = {
            let mut st = self.state.lock().unwrap();
            st.next_order_id += 1;
            st.next_order_id
        };
        if o.kind == "option" {
            // Simulated option orders fill at their limit two seconds later.
            let (q, l) = (o.quantity, o.limit_price);
            self.later(300, move |f| f.status_event(order_id, "Submitted", 0.0, 0.0));
            self.later(2000, move |f| f.status_event(order_id, "Filled", q, l));
            return Ok(order_id);
        }
        self.state.lock().unwrap().orders.insert(
            order_id,
            DemoOrder { symbol: o.symbol, side: o.side, quantity: o.quantity, limit_price: o.limit_price, tif: o.tif, status: "Submitted", at: tokio::time::Instant::now() },
        );
        self.later(300, move |f| f.status_event(order_id, "Submitted", 0.0, 0.0));
        self.later(2000, |f| f.match_orders());
        Ok(order_id)
    }

    async fn cancel_order(&self, order_id: i64) -> Result<(), String> {
        {
            let mut st = self.state.lock().unwrap();
            match st.orders.get_mut(&order_id) {
                Some(o) if o.status == "Submitted" => o.status = "Cancelled",
                _ => return Err("That order isn't working.".into()),
            }
        }
        self.later(300, move |f| f.status_event(order_id, "Cancelled", 0.0, 0.0));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Weekday;

    #[test]
    fn expirations_are_fridays_or_the_day_before_a_holiday() {
        let now = utc_ms(2026, 12, 16, 12).unwrap(); // a Wednesday
        let exp = demo_expirations(now);
        assert_eq!(exp[0], "20261218");
        assert!(exp.contains(&"20261224".to_string()), "Christmas Friday moves to Thursday");
        assert!(exp.contains(&"20270115".to_string()), "third Friday of January");
        for e in &exp {
            let d = NaiveDate::parse_from_str(e, "%Y%m%d").unwrap();
            assert!(d.weekday() == Weekday::Fri || d.weekday() == Weekday::Thu, "{e}");
        }
    }

    #[test]
    fn chain_is_repeatable_and_sane() {
        let now = utc_ms(2026, 12, 16, 12).unwrap();
        let a = demo_chain("AAPL", 230.0, None, now).unwrap();
        let b = demo_chain("AAPL", 230.0, None, now).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.contracts.len(), 40);
        assert!(a.contracts.iter().all(|c| c.bid.unwrap() <= c.ask.unwrap()));
        let other = demo_chain("AAPL", 230.0, Some(&a.expirations[3]), now).unwrap();
        assert_eq!(other.expiry, a.expirations[3]);
    }

    #[tokio::test(start_paused = true)]
    async fn demo_feed_sends_prices_portfolio_and_fills() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let feed = DemoFeed::new(tx, &["AAPL".into()]);
        feed.connect();
        let mut seen = std::collections::HashSet::new();
        while let Ok(e) = rx.try_recv() {
            seen.insert(match e {
                FeedEvent::Status(s) => format!("status:{s}"),
                FeedEvent::Trades(_) => "trades".into(),
                FeedEvent::Reference { .. } => "reference".into(),
                FeedEvent::Details(d) => {
                    assert!(d["AAPL"]["hours"]["sessions"].as_array().is_some_and(|s| !s.is_empty()));
                    "details".into()
                }
                FeedEvent::Account(_) => "account".into(),
                FeedEvent::Portfolio(p) => {
                    assert_eq!(p.len(), 5);
                    "portfolio".into()
                }
                FeedEvent::Activity(a) => {
                    assert_eq!(a.orders.len(), 3);
                    "activity".into()
                }
                other => format!("{other:?}"),
            });
        }
        for e in ["status:demo", "trades", "reference", "details", "account", "portfolio", "activity"] {
            assert!(seen.contains(e), "{e}");
        }
        // A buy far above the price fills two seconds later.
        let price = feed.state.lock().unwrap().price("AAPL");
        let request = OrderRequest {
            kind: "stock".into(), symbol: "AAPL".into(), side: "buy".into(), quantity: 3.0, limit_price: price * 1.2, tif: "DAY".into(),
            legs: None, multiplier: None, account: "DEMO".into(), order_ref: "firn:test".into(),
        };
        let id = feed.submit_order(request).await.unwrap();
        tokio::time::sleep(Duration::from_millis(2600)).await;
        let mut filled = false;
        while let Ok(e) = rx.try_recv() {
            if let FeedEvent::OrderStatus { order_id, status, filled: q, .. } = e {
                if order_id == id && status == "Filled" {
                    assert_eq!(q, 3.0);
                    filled = true;
                }
            }
        }
        assert!(filled);
        assert!(feed.cancel_order(id).await.is_err(), "a filled order can't be cancelled");
        feed.close();
    }

    #[tokio::test]
    async fn search_and_scan() {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let feed = DemoFeed::new(tx, &[]);
        let hits = feed.search_symbols("nest").await.unwrap();
        assert_eq!(hits[0].symbol, "SIX:NESN");
        assert_eq!(hits[0].market, "SIX Swiss Exchange");
        let rows = feed.scan("gainers", "SIX").await.unwrap();
        assert!(rows.windows(2).all(|w| w[0].change >= w[1].change));
        assert_eq!(rows[0].rank, 1);
        assert!(feed.get_option_chain("ZZZZ", None, None).await.is_err());
    }
}
