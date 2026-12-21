//! Prices, account and orders from Interactive Brokers through a running TWS
//! or IB Gateway, on the `ibapi` crate. Orders are only ever sent from
//! `submit_order`, which only the proposal book calls after the user (or the
//! DayTrader under its mandate) confirmed a ticket that passed every check.
//!
//! Connection: one `ibapi` client per session, its own reconnects off; on a
//! drop the feed tears everything down and reconnects with backoff, like the
//! Node feed, so every subscription starts fresh.

use super::{Caps, Core, Feed, FeedEvent, SearchResult};
use crate::activity::{build_trades, clean, is_finished_order, parse_exec_time, Activity, Commission, Execution, OrderRow};
use crate::history::{self, clean_bars, Bar};
use crate::options::{future_expirations, strikes_near, Chain, ChainTotals, OptionQuote};
use crate::portfolio::{Account, RawPosition};
use crate::scanner::{change_pct, locations_from_xml, pick_location_codes, scan_code, scan_symbol, ScanRow};
use crate::sessions::parse_trading_hours;
use crate::symbol::{from_ibkr_contract, market_name, nice_company_name, to_ibkr_contract, StockContract};
use crate::trading::proposals::OrderRequest;
use crate::util::{js_round, now_ms, utc_ms};
use async_trait::async_trait;
use futures::StreamExt;
use ibapi::contracts::{ComboLeg, Contract, ContractDetails, Currency, Exchange, LegAction, OptionRight, SecurityType, Symbol};
use ibapi::market_data::historical::{BarSize, BarTimestamp, ToDuration, WhatToShow};
use ibapi::market_data::realtime::TickTypes;
use ibapi::market_data::{MarketDataType, TradingHours};
use ibapi::orders::{Action, ExecutionFilter, Executions, Order, OrderUpdate, Orders, PlaceOrder, TimeInForce};
use ibapi::subscriptions::SubscriptionItem;
use ibapi::{Client, Error};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;
use tokio::task::JoinHandle;

const OPTION_QUOTE_MS: u64 = 6_000; // how long option quotes stream before the chain is returned
const OPTION_PARAMS_TTL_MS: i64 = 60 * 60_000;
const SCAN_ROWS: u16 = 15;
const SCAN_TIMEOUT: Duration = Duration::from_secs(15);
const SCAN_PARAMS_TIMEOUT: Duration = Duration::from_secs(20);
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(8);
// Trading hours cover about a week; refresh them while the app runs for days in the tray.
const CONTRACT_REFRESH: Duration = Duration::from_secs(6 * 3600);
// Trades placed in TWS aren't pushed to other API clients, so ask again now and then.
const ACTIVITY_REFRESH: Duration = Duration::from_secs(60);
const HISTORY_TIMEOUT: Duration = Duration::from_secs(30);
// Without a market data subscription (common on new paper accounts) TWS sends
// no quotes at all, not even delayed ones, but it does send historical bars.
// Stocks without a quote for this long get their price from the latest bar.
const QUOTE_SILENCE_MS: i64 = 20_000;
const BAR_POLL: Duration = Duration::from_secs(60);
const SEARCH_TIMEOUT: Duration = Duration::from_secs(10);
// IBKR allows one symbol search per second.
const SEARCH_MIN_GAP_MS: i64 = 1_000;
const FLUSH: Duration = Duration::from_secs(2);
const WATCHDOG: Duration = Duration::from_secs(2);

/// Extra data with each quote: 165 = 52-week high/low, 456 = IB dividends.
const GENERIC_TICKS: [u16; 2] = [165, 456];
/// $LEDGER:ALL adds cash and the exchange rate to the base currency, per currency.
const ACCOUNT_TAGS: &[&str] = &["NetLiquidation", "TotalCashValue", "BuyingPower", "AvailableFunds", "GrossPositionValue", "ExcessLiquidity", "$LEDGER:ALL"];

// Tick type codes (TWS API), real-time and delayed.
const LAST_TICKS: [i32; 2] = [4, 68];
const CLOSE_TICKS: [i32; 2] = [9, 75];
const DELAYED_TICKS: [i32; 2] = [68, 75];
const IB_DIVIDENDS: i32 = 59;

/// Quote fields shown in the chart window.
fn detail_field(tick: i32) -> Option<&'static str> {
    Some(match tick {
        1 | 66 => "bid",
        2 | 67 => "ask",
        6 | 72 => "dayHigh",
        7 | 73 => "dayLow",
        14 | 76 => "dayOpen",
        19 => "low52",
        20 => "high52",
        _ => return None,
    })
}

// TWS API message codes, see interactivebrokers.github.io/tws-api/message_codes.html
// Order messages that aren't failures, e.g. 399 "order will be placed when the market opens".
const ORDER_NOTICES: [i32; 3] = [399, 2109, 10349];
const NO_SECURITY: i32 = 200;
const NOT_SUBSCRIBED: [i32; 2] = [354, 10168];

fn order_error_text(code: i32, text: &str) -> String {
    let lower = text.to_lowercase();
    if lower.contains("read-only") || lower.contains("read only") || lower.contains("readonly") {
        return "TWS is in Read-Only API mode. Turn it off under API settings to send orders.".into();
    }
    if code == 201 {
        let reason = text.split_once("reason:").map(|(_, r)| r.trim()).unwrap_or(text);
        return format!("IBKR rejected the order: {reason}");
    }
    if code == 202 {
        return "The order was cancelled.".into();
    }
    if text.is_empty() {
        format!("IBKR error {code}")
    } else {
        format!("IBKR: {text}")
    }
}

/// The code and text of an `ibapi` error (0 when it isn't a TWS message).
fn code_of(e: &Error) -> (i32, String) {
    match e {
        Error::Notice(n) => (n.code, n.message.clone()),
        other => (0, other.to_string()),
    }
}

/// IB dividends tick: "past12,next12,nextDate,nextAmount", e.g. "0.83,0.92,20270115,0.23".
pub fn parse_dividends(value: &str) -> Value {
    let parts: Vec<&str> = value.split(',').collect();
    let num = |i: usize| parts.get(i).filter(|v| !v.is_empty()).and_then(|v| v.parse::<f64>().ok()).filter(|v| v.is_finite());
    let date = parts
        .get(2)
        .filter(|d| d.len() == 8 && d.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|d| utc_ms(d[0..4].parse().ok()?, d[4..6].parse().ok()?, d[6..8].parse().ok()?, 12));
    json!({ "past12": num(0), "next12": num(1), "nextDate": date, "nextAmount": num(3) })
}

fn stock_contract(c: &StockContract) -> Contract {
    Contract {
        symbol: Symbol::from(c.symbol.as_str()),
        security_type: Some(SecurityType::Stock),
        exchange: Exchange::from(c.exchange),
        primary_exchange: Exchange::from(c.primary_exch.unwrap_or("")),
        currency: Currency::from(c.currency),
        ..Default::default()
    }
}

fn con_id_contract(con_id: i32, exchange: &str) -> Contract {
    Contract { contract_id: con_id, exchange: Exchange::from(if exchange.is_empty() { "SMART" } else { exchange }), ..Default::default() }
}

fn sec_type_text(c: &Contract) -> String {
    c.security_type.as_ref().map(|t| t.as_str().to_string()).unwrap_or_default()
}

fn local_symbol(c: &Contract) -> String {
    if c.local_symbol.is_empty() {
        c.symbol.to_string()
    } else {
        c.local_symbol.clone()
    }
}

/// A tick as (type code, value), whichever message carried it.
fn tick_value(t: &TickTypes) -> Option<(i32, f64)> {
    match t {
        TickTypes::Price(p) => Some((i32::from(p.tick_type), p.price)),
        TickTypes::Size(s) => Some((i32::from(s.tick_type), s.size)),
        TickTypes::Generic(g) => Some((i32::from(g.tick_type), g.value)),
        TickTypes::PriceSize(p) => Some((i32::from(p.price_tick_type), p.price)),
        _ => None,
    }
}

struct Position {
    raw: RawPosition,
    has_last: bool,
    tasks: Vec<JoinHandle<()>>,
}

#[derive(Clone)]
struct OptionParams {
    at: i64,
    con_id: i32,
    trading_class: String,
    multiplier: String,
    expirations: Vec<String>,
    strikes: Vec<f64>,
}

#[derive(Default)]
struct State {
    /// The connection's generation; tasks of an older one stop.
    gen: u64,
    client: Option<Arc<Client>>,
    ready: bool,
    connected_at: i64,
    /// Per connection: quotes, positions, account, timers.
    tasks: Vec<JoinHandle<()>>,
    quote_tasks: HashMap<String, JoinHandle<()>>,
    has_last: HashSet<String>,
    quote_at: HashMap<String, i64>,
    bar_prices: HashMap<String, f64>,
    details: BTreeMap<String, Map<String, Value>>,
    details_dirty: bool,
    accounts: Vec<Account>,
    pnl_accounts: HashSet<String>,
    account_dirty: bool,
    positions: Vec<(String, Position)>,
    portfolio_dirty: bool,
    executions: Vec<Execution>,
    commissions: HashMap<String, Commission>,
    orders: Vec<(String, OrderRow)>,
    activity_dirty: bool,
    /// Orders this app sent; kept across reconnects.
    placed: HashSet<i32>,
    /// The last status sent per order, so the two streams don't repeat it.
    last_status: HashMap<i32, (String, f64)>,
    option_params: HashMap<String, OptionParams>,
    location_codes: Option<BTreeMap<&'static str, String>>,
    last_search_at: i64,
}

impl State {
    fn account(&mut self, id: &str) -> &mut Account {
        if let Some(i) = self.accounts.iter().position(|a| a.id == id) {
            return &mut self.accounts[i];
        }
        self.accounts.push(Account { id: id.to_string(), ..Default::default() });
        self.accounts.last_mut().unwrap()
    }

    fn set_detail(&mut self, symbol: &str, key: &str, value: Value) {
        self.details.entry(symbol.to_string()).or_default().insert(key.to_string(), value);
        self.details_dirty = true;
    }

    fn position(&mut self, key: &str) -> Option<&mut Position> {
        self.positions.iter_mut().find(|(k, _)| k == key).map(|(_, p)| p)
    }
}

pub struct IbkrFeed {
    core: Core,
    me: Weak<IbkrFeed>,
    host: String,
    port: u16,
    client_id: i32,
    state: Mutex<State>,
}

impl IbkrFeed {
    /// `settings`: `{ host, port, clientId }`.
    pub fn new(tx: UnboundedSender<FeedEvent>, symbols: &[String], settings: &Value) -> Arc<Self> {
        let host = settings["host"].as_str().filter(|h| !h.is_empty()).unwrap_or("127.0.0.1").to_string();
        let port = settings["port"].as_u64().filter(|p| *p > 0 && *p < 65536).unwrap_or(7497) as u16;
        let client_id = settings["clientId"].as_i64().unwrap_or(17) as i32;
        Arc::new_cyclic(|me| IbkrFeed { core: Core::new(tx, symbols), me: me.clone(), host, port, client_id, state: Mutex::new(State::default()) })
    }

    /// The live client of the current connection.
    fn client(&self) -> Option<(Arc<Client>, u64)> {
        let s = self.state.lock().unwrap();
        if !s.ready {
            return None;
        }
        s.client.clone().map(|c| (c, s.gen))
    }

    fn current(&self, generation: u64) -> bool {
        let s = self.state.lock().unwrap();
        s.gen == generation && !self.core.is_closed()
    }

    /// Spawns a task of the current connection; it ends with the connection.
    fn spawn_conn<F>(&self, f: impl FnOnce(Arc<IbkrFeed>, Arc<Client>, u64) -> F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let Some(me) = self.me.upgrade() else { return };
        let Some((client, generation)) = self.client() else { return };
        let task = tokio::spawn(f(me, client, generation));
        let mut s = self.state.lock().unwrap();
        if s.gen == generation {
            s.tasks.retain(|t| !t.is_finished());
            s.tasks.push(task);
        } else {
            task.abort();
        }
    }

    // ---- Connection ------------------------------------------------------

    fn start(&self) {
        self.teardown();
        // While retrying, keep showing why instead of flashing "connecting".
        let status = self.core.status();
        if status.as_deref() != Some("no-gateway") && status.as_deref() != Some("offline") {
            self.core.set_status("connecting");
        }
        let generation = self.state.lock().unwrap().gen;
        let me = self.me.clone();
        let (address, client_id) = (format!("{}:{}", self.host, self.port), self.client_id);
        self.core.keep(tokio::spawn(async move {
            let result = Client::builder().address(address).client_id(client_id).max_reconnect_attempts(0).connect().await;
            let Some(feed) = me.upgrade() else { return };
            if !feed.current(generation) {
                return;
            }
            match result {
                Ok(client) => feed.on_connected(Arc::new(client), generation).await,
                Err(Error::ClientIdInUse { .. }) => feed.core.set_status("client-id-in-use"),
                Err(e) => {
                    eprintln!("IBKR: {e}");
                    feed.lost("no-gateway");
                }
            }
        }));
    }

    async fn on_connected(&self, client: Arc<Client>, generation: u64) {
        if let Err(e) = client.switch_market_data_type(MarketDataType::Delayed).await {
            eprintln!("IBKR market data type: {e}");
        }
        let symbols = {
            let mut s = self.state.lock().unwrap();
            if s.gen != generation {
                return;
            }
            s.client = Some(client.clone());
            s.ready = true;
            s.connected_at = now_ms();
            self.core.symbols()
        };
        self.core.reset_backoff();
        self.core.set_status("live");
        for symbol in &symbols {
            self.request(symbol);
        }
        self.watch_connection();
        self.stream_positions();
        self.stream_account();
        self.stream_orders();
        self.refresh_activity();
        self.timer(ACTIVITY_REFRESH, ACTIVITY_REFRESH, |f| f.refresh_activity());
        self.timer(CONTRACT_REFRESH, CONTRACT_REFRESH, |f| {
            for s in f.core.symbols() {
                f.request_contract(&s);
            }
        });
        self.timer(Duration::from_millis(QUOTE_SILENCE_MS as u64), BAR_POLL, |f| {
            f.spawn_conn(|f, _, _| async move { f.poll_bars().await });
        });
        self.timer(FLUSH, FLUSH, |f| f.flush());
    }

    /// Runs `f` after `first`, then every `every`, while the connection lasts.
    fn timer(&self, first: Duration, every: Duration, f: impl Fn(&IbkrFeed) + Send + Sync + 'static) {
        self.spawn_conn(|feed, _, generation| async move {
            let weak = Arc::downgrade(&feed);
            drop(feed);
            tokio::time::sleep(first).await;
            loop {
                let Some(feed) = weak.upgrade() else { return };
                if !feed.current(generation) {
                    return;
                }
                f(&feed);
                drop(feed);
                tokio::time::sleep(every).await;
            }
        });
    }

    /// Connection lost (socket closed) and TWS's link to IB (1100/1101/1102).
    fn watch_connection(&self) {
        self.spawn_conn(|feed, client, generation| async move {
            let weak = Arc::downgrade(&feed);
            drop(feed);
            loop {
                tokio::time::sleep(WATCHDOG).await;
                let Some(feed) = weak.upgrade() else { return };
                if !feed.current(generation) {
                    return;
                }
                if !client.is_connected() {
                    feed.lost("offline");
                    return;
                }
            }
        });
        self.spawn_conn(|feed, client, generation| async move {
            let mut notices = client.notice_stream();
            while let Some(event) = notices.next().await {
                if !feed.current(generation) {
                    return;
                }
                if let ibapi::notices::NoticeEvent::Notice(n) = event {
                    match n.code {
                        1100 => feed.core.set_status("offline"),
                        1101 | 1102 => feed.core.set_status("live"),
                        _ => {}
                    }
                }
            }
        });
    }

    fn lost(&self, state: &str) {
        self.teardown();
        self.core.set_status(state);
        let delay = self.core.next_reconnect_delay();
        let me = self.me.clone();
        let generation = self.state.lock().unwrap().gen;
        self.core.keep(tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if let Some(feed) = me.upgrade() {
                if feed.current(generation) {
                    feed.start();
                }
            }
        }));
    }

    /// Ends the connection and everything that belongs to it.
    fn teardown(&self) {
        let (client, tasks) = {
            let mut s = self.state.lock().unwrap();
            s.gen += 1;
            s.ready = false;
            let mut tasks: Vec<JoinHandle<()>> = s.tasks.drain(..).collect();
            tasks.extend(s.quote_tasks.drain().map(|(_, t)| t));
            for (_, p) in s.positions.drain(..) {
                tasks.extend(p.tasks);
            }
            s.has_last.clear();
            s.details.clear();
            s.pnl_accounts.clear();
            s.location_codes = None;
            s.last_status.clear();
            (s.client.take(), tasks)
        };
        for t in tasks {
            t.abort();
        }
        if let Some(c) = client {
            tokio::spawn(async move { c.disconnect().await });
        }
    }

    // ---- Quotes ---------------------------------------------------------------

    fn request(&self, symbol: &str) {
        let Some(contract) = to_ibkr_contract(symbol) else {
            self.core.emit(FeedEvent::SymbolError { symbol: symbol.into(), message: "IBKR feed doesn't know this market.".into() });
            return;
        };
        let sym = symbol.to_string();
        let Some(me) = self.me.upgrade() else { return };
        let Some((client, generation)) = self.client() else { return };
        let task = tokio::spawn(async move {
            let contract = stock_contract(&contract);
            let sub = client.market_data(&contract).generic_ticks(GENERIC_TICKS).subscribe().await;
            let mut sub = match sub {
                Ok(sub) => sub,
                Err(e) => return me.symbol_error(&sym, &e),
            };
            while let Some(item) = sub.next().await {
                if !me.current(generation) {
                    return;
                }
                match item {
                    Ok(SubscriptionItem::Data(tick)) => me.on_tick(&sym, &tick),
                    Ok(_) => {}
                    Err(e) => return me.symbol_error(&sym, &e),
                }
            }
        });
        {
            let mut s = self.state.lock().unwrap();
            if s.gen != generation {
                task.abort();
                return;
            }
            if let Some(old) = s.quote_tasks.insert(symbol.to_string(), task) {
                old.abort();
            }
        }
        self.request_contract(symbol);
    }

    fn symbol_error(&self, symbol: &str, e: &Error) {
        let (code, _) = code_of(e);
        let message = if code == NO_SECURITY {
            "IBKR has no stock with this symbol."
        } else if NOT_SUBSCRIBED.contains(&code) {
            "Your IBKR account has no market data for this symbol."
        } else {
            return;
        };
        self.core.emit(FeedEvent::SymbolError { symbol: symbol.into(), message: message.into() });
    }

    fn on_tick(&self, symbol: &str, tick: &TickTypes) {
        if let TickTypes::String(s) = tick {
            if i32::from(s.tick_type) == IB_DIVIDENDS {
                self.state.lock().unwrap().set_detail(symbol, "dividends", parse_dividends(&s.value));
            }
            return;
        }
        let TickTypes::Price(p) = tick else { return };
        let (field, value) = (i32::from(p.tick_type), p.price);
        if !value.is_finite() || value <= 0.0 {
            return;
        }
        if let Some(key) = detail_field(field) {
            self.state.lock().unwrap().set_detail(symbol, key, json!(value));
            return;
        }
        let is_last = LAST_TICKS.contains(&field);
        let is_close = CLOSE_TICKS.contains(&field);
        if !is_last && !is_close {
            return;
        }
        {
            let mut s = self.state.lock().unwrap();
            s.quote_at.insert(symbol.to_string(), now_ms());
            // Use the previous close only until a real trade comes in.
            if is_close && s.has_last.contains(symbol) {
                drop(s);
                self.core.reference(symbol, value);
                return;
            }
            if is_last {
                s.has_last.insert(symbol.to_string());
            }
        }
        if is_close {
            self.core.reference(symbol, value);
        }
        let currency = to_ibkr_contract(symbol).map(|c| c.currency.to_string());
        self.core.push(crate::stock::Trade { symbol: symbol.into(), price: value, time: now_ms(), currency, delayed: DELAYED_TICKS.contains(&field), is_close });
    }

    /// Company name, industry and trading hours (with holidays) for a watchlist stock.
    fn request_contract(&self, symbol: &str) {
        let Some(contract) = to_ibkr_contract(symbol) else { return };
        let sym = symbol.to_string();
        self.spawn_conn(|feed, client, generation| async move {
            let contract = stock_contract(&contract);
            let Ok(Ok(details)) = tokio::time::timeout(SNAPSHOT_TIMEOUT, client.contract_details(&contract).fetch()).await else { return };
            // US symbols can match several listings; keep the first.
            let Some(d) = details.first() else { return };
            if !feed.current(generation) || !feed.core.has(&sym) {
                return;
            }
            let mut s = feed.state.lock().unwrap();
            s.set_detail(
                &sym,
                "company",
                json!({ "name": nice_company_name(&d.long_name), "industry": Some(&d.industry).filter(|i| !i.is_empty()), "category": Some(&d.category).filter(|c| !c.is_empty()) }),
            );
            if let Some(hours) = parse_trading_hours(&d.liquid_hours.join(";"), &d.time_zone_id) {
                s.set_detail(&sym, "hours", serde_json::to_value(hours).unwrap());
            }
        });
    }

    /// Prices from 5-minute bars for stocks TWS sends no quotes for. Marked
    /// delayed: a bar price can be up to a few minutes old.
    async fn poll_bars(&self) {
        let now = now_ms();
        for symbol in self.core.symbols() {
            let (quoted, connected_at) = {
                let s = self.state.lock().unwrap();
                (s.quote_at.get(&symbol).copied(), s.connected_at)
            };
            match quoted {
                Some(q) if now - q < QUOTE_SILENCE_MS => continue,
                None if now - connected_at < QUOTE_SILENCE_MS => continue,
                _ => {}
            }
            let Ok(bars) = self.get_history(&symbol, "1D").await else { continue };
            let Some(last) = bars.last().filter(|b| b.c > 0.0) else { continue };
            if self.client().is_none() {
                return;
            }
            self.state.lock().unwrap().bar_prices.insert(symbol.clone(), last.c);
            let currency = to_ibkr_contract(&symbol).map(|c| c.currency.to_string());
            self.core.push(crate::stock::Trade { symbol: symbol.clone(), price: last.c, time: now, currency, delayed: true, is_close: false });
        }
    }

    // ---- Positions and the account ---------------------------------------------

    fn stream_positions(&self) {
        self.spawn_conn(|feed, client, generation| async move {
            let Ok(mut sub) = client.positions().await else { return };
            while let Some(item) = sub.next().await {
                if !feed.current(generation) {
                    return;
                }
                match item {
                    Ok(SubscriptionItem::Data(ibapi::accounts::PositionUpdate::Position(p))) => feed.on_position(&p.account, &p.contract, p.position, p.average_cost),
                    Ok(SubscriptionItem::Data(ibapi::accounts::PositionUpdate::End)) => {
                        feed.state.lock().unwrap().portfolio_dirty = true;
                        feed.flush();
                    }
                    Ok(_) => {}
                    Err(_) => return,
                }
            }
        });
    }

    fn on_position(&self, account: &str, contract: &Contract, quantity: f64, avg_cost: f64) {
        let key = format!("{account}|{}", contract.contract_id);
        let mut s = self.state.lock().unwrap();
        if !quantity.is_finite() || quantity == 0.0 {
            if let Some(i) = s.positions.iter().position(|(k, _)| *k == key) {
                let (_, p) = s.positions.remove(i);
                for t in p.tasks {
                    t.abort();
                }
                s.portfolio_dirty = true;
            }
            return;
        }
        if let Some(p) = s.position(&key) {
            p.raw.quantity = quantity;
            p.raw.avg_cost = avg_cost;
            s.portfolio_dirty = true;
            return;
        }
        let raw = RawPosition {
            key: key.clone(),
            account: account.into(),
            con_id: Some(contract.contract_id as i64),
            symbol: local_symbol(contract),
            sec_type: sec_type_text(contract),
            currency: contract.currency.to_string(),
            quantity,
            avg_cost,
            multiplier: contract.multiplier.filter(|m| *m > 0.0).unwrap_or(1.0),
            ..Default::default()
        };
        s.positions.push((key.clone(), Position { raw, has_last: false, tasks: Vec::new() }));
        s.portfolio_dirty = true;
        drop(s);
        let (con_id, exchange) = (contract.contract_id, contract.exchange.to_string());
        let mut tasks = Vec::new();
        if con_id != 0 {
            // Industry and name for the allocation view; positions don't carry them.
            let k = key.clone();
            tasks.push(self.position_task(move |feed, client, generation| async move {
                if let Some(d) = contract_info(&client, &con_id_contract(con_id, "SMART")).await {
                    if !feed.current(generation) {
                        return;
                    }
                    let mut s = feed.state.lock().unwrap();
                    if let Some(p) = s.position(&k) {
                        p.raw.industry = Some(d.industry.clone()).filter(|i| !i.is_empty());
                        p.raw.name = nice_company_name(&d.long_name);
                        s.portfolio_dirty = true;
                    }
                }
            }));
            if !account.is_empty() {
                let (k, acct) = (key.clone(), account.to_string());
                tasks.push(self.position_task(move |feed, client, generation| async move {
                    let Ok(mut sub) = client.pnl_single(acct.as_str(), con_id).subscribe().await else { return };
                    while let Some(item) = sub.next().await {
                        if !feed.current(generation) {
                            return;
                        }
                        let Ok(SubscriptionItem::Data(pnl)) = item else { continue };
                        let mut s = feed.state.lock().unwrap();
                        if let Some(p) = s.position(&k) {
                            // TWS sends a huge sentinel value when a number isn't available.
                            p.raw.daily_pnl = pnl.daily_pnl.and_then(clean);
                            p.raw.pnl_value = pnl.value.and_then(clean);
                            s.portfolio_dirty = true;
                        }
                    }
                }));
            }
        }
        let k = key.clone();
        tasks.push(self.position_task(move |feed, client, generation| async move {
            let contract = con_id_contract(con_id, &exchange);
            let Ok(mut sub) = client.market_data(&contract).subscribe().await else { return };
            while let Some(item) = sub.next().await {
                if !feed.current(generation) {
                    return;
                }
                let Ok(SubscriptionItem::Data(TickTypes::Price(p))) = item else {
                    continue;
                };
                let (field, value) = (i32::from(p.tick_type), p.price);
                if !value.is_finite() || value <= 0.0 {
                    continue;
                }
                let is_last = LAST_TICKS.contains(&field);
                if !is_last && !CLOSE_TICKS.contains(&field) {
                    continue;
                }
                let mut s = feed.state.lock().unwrap();
                let Some(pos) = s.position(&k) else { return };
                if !is_last && pos.has_last {
                    continue;
                }
                pos.has_last |= is_last;
                pos.raw.price = Some(value);
                pos.raw.delayed = DELAYED_TICKS.contains(&field);
                s.portfolio_dirty = true;
            }
        }));
        let mut s = self.state.lock().unwrap();
        match s.position(&key) {
            Some(p) => p.tasks = tasks,
            None => tasks.iter().for_each(|t| t.abort()),
        }
    }

    fn position_task<F>(&self, f: impl FnOnce(Arc<IbkrFeed>, Arc<Client>, u64) -> F) -> JoinHandle<()>
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        match (self.me.upgrade(), self.client()) {
            (Some(me), Some((client, generation))) => tokio::spawn(f(me, client, generation)),
            _ => tokio::spawn(async {}),
        }
    }

    fn stream_account(&self) {
        self.spawn_conn(|feed, client, generation| async move {
            let Ok(mut sub) = client.account_summary("All", ACCOUNT_TAGS).await else { return };
            while let Some(item) = sub.next().await {
                if !feed.current(generation) {
                    return;
                }
                let Ok(SubscriptionItem::Data(ibapi::accounts::AccountSummaryResult::Summary(row))) = item else { continue };
                feed.on_account_value(&row.account, &row.tag, &row.value, &row.currency);
            }
        });
        // TWS lists the accounts this login can see; ask for each one's daily P&L.
        self.spawn_conn(|feed, client, generation| async move {
            let Ok(list) = client.managed_accounts().await else { return };
            for id in list.into_iter().map(|a| a.trim().to_string()).filter(|a| !a.is_empty()) {
                {
                    let mut s = feed.state.lock().unwrap();
                    if s.gen != generation || !s.pnl_accounts.insert(id.clone()) {
                        continue;
                    }
                    s.account(&id);
                }
                let (f2, c2, i2) = (feed.clone(), client.clone(), id.clone());
                feed.spawn_conn(move |_, _, _| async move {
                    let Ok(mut sub) = c2.pnl(i2.as_str()).subscribe().await else { return };
                    while let Some(item) = sub.next().await {
                        if !f2.current(generation) {
                            return;
                        }
                        let Ok(SubscriptionItem::Data(pnl)) = item else { continue };
                        let mut s = f2.state.lock().unwrap();
                        let a = s.account(&i2);
                        a.daily_pnl = pnl.daily_pnl.and_then(clean);
                        a.unrealized_pnl = pnl.unrealized_pnl.and_then(clean);
                        a.realized_pnl = pnl.realized_pnl.and_then(clean);
                        s.account_dirty = true;
                    }
                });
            }
        });
    }

    fn on_account_value(&self, account: &str, tag: &str, value: &str, currency: &str) {
        let v: f64 = value.parse().unwrap_or(f64::NAN);
        let mut s = self.state.lock().unwrap();
        // Ledger rows, one per currency (plus "BASE", the sum, which is skipped).
        if (tag == "CashBalance" || tag == "ExchangeRate") && !currency.is_empty() && currency != "BASE" {
            let a = s.account(account);
            let map = if tag == "CashBalance" { a.cash_by_currency.get_or_insert_with(Default::default) } else { a.rates.get_or_insert_with(Default::default) };
            map.insert(currency.into(), v);
            s.account_dirty = true;
            return;
        }
        let a = s.account(account);
        let slot = match tag {
            "NetLiquidation" => &mut a.net_liquidation,
            "TotalCashValue" => &mut a.cash,
            "BuyingPower" => &mut a.buying_power,
            "AvailableFunds" => &mut a.available_funds,
            "GrossPositionValue" => &mut a.gross_position_value,
            "ExcessLiquidity" => &mut a.excess_liquidity,
            _ => return,
        };
        *slot = Some(v).filter(|x| x.is_finite());
        if !currency.is_empty() {
            a.currency = Some(currency.into());
        }
        s.account_dirty = true;
    }

    // ---- Activity and order updates ---------------------------------------------

    /// Asks for recent executions and every open order of the account.
    fn refresh_activity(&self) {
        self.spawn_conn(|feed, client, generation| async move {
            if let Ok(mut sub) = client.executions(ExecutionFilter::default()).await {
                while let Some(Ok(item)) = sub.next().await {
                    if let SubscriptionItem::Data(e) = item {
                        feed.on_execution_item(e);
                    }
                }
            }
            let Ok(mut sub) = client.all_open_orders().await else { return };
            let mut fresh: Vec<(String, OrderRow)> = Vec::new();
            while let Some(Ok(item)) = sub.next().await {
                match item {
                    SubscriptionItem::Data(Orders::OpenOrder(o)) => {
                        let key = order_key(o.order.perm_id, o.order.order_id);
                        fresh.retain(|(k, _)| *k != key);
                        if let Some(row) = order_row(&o.contract, &o.order, o.order_state.status.as_str()) {
                            fresh.push((key, row));
                        }
                    }
                    SubscriptionItem::Data(Orders::OrderStatus(st)) => apply_status(&mut fresh, &st),
                    _ => {}
                }
            }
            if !feed.current(generation) {
                return;
            }
            // Orders missing from the fresh list were filled or cancelled meanwhile.
            let mut s = feed.state.lock().unwrap();
            s.orders = fresh;
            s.activity_dirty = true;
        });
    }

    fn on_execution_item(&self, e: Executions) {
        let mut s = self.state.lock().unwrap();
        match e {
            Executions::ExecutionData(d) => {
                let x = &d.execution;
                if x.execution_id.is_empty() {
                    return;
                }
                let view = execution_view(&d.contract, x);
                s.executions.retain(|old| old.exec_id != view.exec_id);
                s.executions.push(view);
            }
            Executions::CommissionAndFeesReport(r) => {
                s.commissions.insert(
                    r.execution_id.clone(),
                    Commission { commission: r.commission_and_fees, currency: r.currency.clone(), realized_pnl: r.realized_pnl.unwrap_or(f64::MAX) },
                );
            }
        }
        s.activity_dirty = true;
    }

    /// This client's order updates: fills, statuses and errors for orders the app sent.
    fn stream_orders(&self) {
        self.spawn_conn(|feed, client, generation| async move {
            let Ok(mut sub) = client.order_update_stream().await else { return };
            while let Some(item) = sub.next().await {
                if !feed.current(generation) {
                    return;
                }
                match item {
                    Ok(SubscriptionItem::Data(update)) => match update {
                        OrderUpdate::OrderStatus(st) => feed.on_order_status(&st),
                        OrderUpdate::OpenOrder(o) => {
                            let key = order_key(o.order.perm_id, o.order.order_id);
                            let mut s = feed.state.lock().unwrap();
                            s.orders.retain(|(k, _)| *k != key);
                            if let Some(row) = order_row(&o.contract, &o.order, o.order_state.status.as_str()) {
                                s.orders.push((key, row));
                            }
                            s.activity_dirty = true;
                        }
                        OrderUpdate::ExecutionData(d) => feed.on_execution_item(Executions::ExecutionData(d)),
                        OrderUpdate::CommissionAndFeesReport(r) => feed.on_execution_item(Executions::CommissionAndFeesReport(r)),
                        _ => {}
                    },
                    Ok(SubscriptionItem::Notice(n)) => {
                        if let Some(id) = n.request_id {
                            feed.order_error(id, n.code, &n.message);
                        }
                    }
                    Ok(_) => {}
                    Err(_) => return,
                }
            }
        });
    }

    fn on_order_status(&self, st: &ibapi::orders::OrderStatus) {
        let status = st.status.as_str().to_string();
        let mut s = self.state.lock().unwrap();
        apply_status(&mut s.orders, st);
        s.activity_dirty = true;
        if !s.placed.contains(&st.order_id) {
            return;
        }
        let avg = st.average_fill_price.unwrap_or(0.0);
        if s.last_status.get(&st.order_id) == Some(&(status.clone(), st.filled)) {
            return;
        }
        s.last_status.insert(st.order_id, (status.clone(), st.filled));
        drop(s);
        self.core.emit(FeedEvent::OrderStatus { order_id: st.order_id as i64, status, filled: st.filled, avg_price: avg });
    }

    /// An error about one of this app's orders; other ids are ignored.
    fn order_error(&self, order_id: i32, code: i32, message: &str) {
        if ORDER_NOTICES.contains(&code) || !self.state.lock().unwrap().placed.contains(&order_id) {
            return;
        }
        self.core.emit(FeedEvent::OrderError { order_id: order_id as i64, message: order_error_text(code, message) });
    }

    fn flush(&self) {
        self.core.flush_trades();
        let mut events = Vec::new();
        {
            let mut s = self.state.lock().unwrap();
            if std::mem::take(&mut s.details_dirty) {
                events.push(FeedEvent::Details(s.details.iter().map(|(k, v)| (k.clone(), Value::Object(v.clone()))).collect()));
            }
            if std::mem::take(&mut s.account_dirty) {
                events.push(FeedEvent::Account(s.accounts.clone()));
            }
            if std::mem::take(&mut s.portfolio_dirty) {
                events.push(FeedEvent::Portfolio(s.positions.iter().map(|(_, p)| p.raw.clone()).collect()));
            }
            if std::mem::take(&mut s.activity_dirty) {
                events.push(FeedEvent::Activity(Activity { trades: build_trades(&s.executions, &s.commissions), orders: s.orders.iter().map(|(_, o)| o.clone()).collect() }));
            }
        }
        for e in events {
            self.core.emit(e);
        }
    }

    // ---- Requests the manager makes -----------------------------------------------

    fn need_client(&self, message: &str) -> Result<Arc<Client>, String> {
        self.client().map(|c| c.0).ok_or_else(|| message.to_string())
    }

    /// One price snapshot: last and previous close, and whether they're delayed.
    async fn snapshot(client: &Client, contract: &Contract) -> (Option<f64>, Option<f64>, bool) {
        let ticks = client.market_data(contract).fetch_snapshot(SNAPSHOT_TIMEOUT).await.unwrap_or_default();
        let (mut last, mut close, mut delayed) = (None, None, false);
        for t in &ticks {
            if let TickTypes::Price(p) = t {
                let f = i32::from(p.tick_type);
                if !(p.price > 0.0) {
                    continue;
                }
                if LAST_TICKS.contains(&f) {
                    last = Some(p.price);
                } else if CLOSE_TICKS.contains(&f) {
                    close = Some(p.price);
                }
                delayed |= DELAYED_TICKS.contains(&f);
            }
        }
        (last, close, delayed)
    }

    /// Scanner location codes, read once from TWS's scanner parameters.
    async fn location_codes(&self, client: &Client) -> BTreeMap<&'static str, String> {
        if let Some(c) = self.state.lock().unwrap().location_codes.clone() {
            return c;
        }
        let xml = tokio::time::timeout(SCAN_PARAMS_TIMEOUT, client.scanner_parameters()).await.ok().and_then(|r| r.ok()).unwrap_or_default();
        let codes = pick_location_codes(&locations_from_xml(&xml));
        if !xml.is_empty() {
            self.state.lock().unwrap().location_codes = Some(codes.clone());
        }
        codes
    }

    /// Expirations and strikes for a stock, kept an hour.
    async fn option_params(&self, client: &Client, symbol: &str, underlying: &StockContract) -> Result<OptionParams, String> {
        if let Some(p) = self.state.lock().unwrap().option_params.get(symbol).filter(|p| now_ms() - p.at < OPTION_PARAMS_TTL_MS) {
            return Ok(p.clone());
        }
        let info = contract_info(client, &stock_contract(underlying)).await.filter(|d| d.contract.contract_id != 0).ok_or("TWS couldn't find this stock.")?;
        let con_id = info.contract.contract_id;
        let rows = tokio::time::timeout(SNAPSHOT_TIMEOUT, client.option_chain(underlying.symbol.as_str(), SecurityType::Stock, con_id).fetch())
            .await
            .map_err(|_| "TWS didn't send the option chain in time.".to_string())?
            .map_err(|e| format!("TWS has no options for this stock: {}", code_of(&e).1))?;
        // SMART lists every strike and expiry across exchanges; use the main trading class.
        let smart: Vec<_> = rows.iter().filter(|r| r.exchange == "SMART").collect();
        let pool: Vec<_> = if smart.is_empty() { rows.iter().collect() } else { smart };
        let pick = pool.into_iter().max_by_key(|r| r.expirations.len()).ok_or("This stock has no listed options.")?;
        let params = OptionParams {
            at: now_ms(),
            con_id,
            trading_class: pick.trading_class.clone(),
            multiplier: if pick.multiplier.is_empty() { "100".into() } else { pick.multiplier.clone() },
            expirations: pick.expirations.iter().map(|e| e.to_string()).collect(),
            strikes: pick.strikes.clone(),
        };
        self.state.lock().unwrap().option_params.insert(symbol.to_string(), params.clone());
        Ok(params)
    }

    fn option_contract(underlying: &StockContract, expiry: &str, strike: f64, right: &str, multiplier: &str, trading_class: Option<&str>) -> Contract {
        Contract {
            symbol: Symbol::from(underlying.symbol.as_str()),
            security_type: Some(SecurityType::Option),
            exchange: Exchange::from("SMART"),
            currency: Currency::from(underlying.currency),
            last_trade_date_or_contract_month: expiry.parse().ok(),
            strike: Some(strike),
            right: Some(if right == "C" { OptionRight::Call } else { OptionRight::Put }),
            multiplier: multiplier.parse().ok(),
            trading_class: trading_class.unwrap_or("").to_string(),
            ..Default::default()
        }
    }

    /// The contract for an option order: the option itself for one leg, or a
    /// combo (BAG) of both legs for a spread, so they fill together.
    async fn option_order_contract(&self, client: &Client, symbol: &str, legs: &[crate::trading::guard::Leg], multiplier: Option<f64>) -> Result<Contract, String> {
        let underlying = to_ibkr_contract(symbol).ok_or("IBKR feed doesn't know this market.")?;
        if legs.is_empty() {
            return Err("The order has no legs.".into());
        }
        let class = self.state.lock().unwrap().option_params.get(symbol).map(|p| p.trading_class.clone());
        let m = crate::util::js_num(multiplier.filter(|m| *m > 0.0).unwrap_or(100.0));
        let option = |l: &crate::trading::guard::Leg| Self::option_contract(&underlying, &l.expiry, l.strike, &l.right, &m, class.as_deref());
        if legs.len() == 1 {
            return Ok(option(&legs[0]));
        }
        let mut combo = Vec::new();
        for l in legs {
            let info = contract_info(client, &option(l)).await.filter(|d| d.contract.contract_id != 0).ok_or("TWS couldn't find one of the option contracts.")?;
            combo.push(ComboLeg {
                contract_id: info.contract.contract_id,
                ratio: 1,
                action: if l.action == "sell" { LegAction::Sell } else { LegAction::Buy },
                exchange: "SMART".into(),
                ..Default::default()
            });
        }
        Ok(Contract {
            symbol: Symbol::from(underlying.symbol.as_str()),
            security_type: Some(SecurityType::Spread),
            exchange: Exchange::from("SMART"),
            currency: Currency::from(underlying.currency),
            combo_legs: combo,
            ..Default::default()
        })
    }
}

fn order_key(perm_id: i64, order_id: i32) -> String {
    if perm_id != 0 {
        format!("perm:{perm_id}")
    } else {
        format!("order:{order_id}")
    }
}

/// An open order as the Portfolio page shows it, or None once it is done.
fn order_row(contract: &Contract, order: &Order, status: &str) -> Option<OrderRow> {
    if is_finished_order(status) {
        return None;
    }
    let action = order.action.as_str();
    Some(OrderRow {
        key: order_key(order.perm_id, order.order_id),
        account: order.account.clone(),
        symbol: local_symbol(contract),
        sec_type: sec_type_text(contract),
        currency: contract.currency.to_string(),
        side: if action == "SELL" || action == "SSHORT" { "sell" } else { "buy" }.into(),
        quantity: order.total_quantity,
        filled: 0.0,
        order_type: order.order_type.as_ref().map(|t| t.as_str().to_string()).unwrap_or_default(),
        limit: order.limit_price.and_then(clean),
        stop: order.aux_price.and_then(clean),
        tif: Some(order.tif.as_str()).filter(|t| !t.is_empty()).unwrap_or("DAY").to_string(),
        status: status.into(),
    })
}

fn apply_status(orders: &mut Vec<(String, OrderRow)>, st: &ibapi::orders::OrderStatus) {
    let key = order_key(st.perm_id, st.order_id);
    let status = st.status.as_str();
    if is_finished_order(status) {
        orders.retain(|(k, _)| *k != key);
    } else if let Some((_, o)) = orders.iter_mut().find(|(k, _)| *k == key) {
        o.status = status.into();
        o.filled = st.filled;
    }
}

fn execution_view(contract: &Contract, x: &ibapi::orders::Execution) -> Execution {
    Execution {
        exec_id: x.execution_id.clone(),
        order_key: if x.perm_id != 0 { format!("perm:{}", x.perm_id) } else { format!("exec:{}", x.execution_id) },
        time: parse_exec_time(&x.time),
        account: x.account.clone(),
        symbol: local_symbol(contract),
        sec_type: sec_type_text(contract),
        currency: contract.currency.to_string(),
        side: if matches!(x.side, ibapi::orders::ExecutionSide::Sold) { "sell" } else { "buy" },
        shares: x.shares,
        price: x.price,
    }
}

/// Contract details (name, industry, conId) for a contract, or None.
async fn contract_info(client: &Client, contract: &Contract) -> Option<ContractDetails> {
    tokio::time::timeout(SNAPSHOT_TIMEOUT, client.contract_details(contract).fetch()).await.ok()?.ok()?.into_iter().next()
}

fn history_error(e: &Error) -> Option<String> {
    let (code, text) = code_of(e);
    let lower = text.to_lowercase();
    // "HMDS query returned no data" means an empty range, not a failure.
    if lower.contains("no data") {
        return None;
    }
    Some(if code == NO_SECURITY {
        "IBKR has no stock with this symbol.".into()
    } else if lower.contains("pacing") {
        "IBKR limits how fast history loads. Try again in a minute.".into()
    } else if lower.contains("permission") || lower.contains("subscription") {
        "Your IBKR account has no market data permissions for this history.".into()
    } else if text.is_empty() {
        "TWS couldn't load the history.".into()
    } else {
        format!("TWS couldn't load the history: {text}")
    })
}

#[async_trait]
impl Feed for IbkrFeed {
    fn caps(&self) -> Caps {
        Caps { portfolio: true, history: true, scanner: true, options: true, orders: true, activity: true }
    }

    fn connect(&self) {
        self.start();
    }

    fn subscribe(&self, symbol: &str) {
        if self.core.add(symbol) && self.client().is_some() {
            self.request(symbol);
        }
    }

    fn unsubscribe(&self, symbol: &str) {
        if !self.core.remove(symbol) {
            return;
        }
        let mut s = self.state.lock().unwrap();
        if let Some(t) = s.quote_tasks.remove(symbol) {
            t.abort(); // dropping the subscription cancels it at TWS
        }
        s.has_last.remove(symbol);
        s.details.remove(symbol);
    }

    fn close(&self) {
        self.teardown();
        self.core.close();
    }

    /// Searches IBKR for stocks by ticker or company name.
    async fn search_symbols(&self, query: &str) -> Result<Vec<SearchResult>, String> {
        self.need_client("Connect to TWS or IB Gateway to search.")?;
        let wait = { SEARCH_MIN_GAP_MS - (now_ms() - self.state.lock().unwrap().last_search_at) };
        if wait > 0 {
            tokio::time::sleep(Duration::from_millis(wait as u64)).await;
        }
        let client = self.need_client("Lost the connection to TWS.")?;
        self.state.lock().unwrap().last_search_at = now_ms();
        let found = tokio::time::timeout(SEARCH_TIMEOUT, client.matching_symbols(query))
            .await
            .map_err(|_| "TWS didn't answer the search. Try again.".to_string())?
            .map_err(|e| format!("TWS couldn't search: {}", code_of(&e).1))?;
        let mut results: Vec<SearchResult> = Vec::new();
        for d in found {
            let c = &d.contract;
            if c.security_type != Some(SecurityType::Stock) {
                continue;
            }
            let primary = c.primary_exchange.to_string();
            let Some(symbol) = from_ibkr_contract(&c.symbol.to_string(), &primary, &c.currency.to_string()) else { continue };
            if results.iter().any(|r| r.symbol == symbol) {
                continue;
            }
            results.push(SearchResult {
                ticker: symbol.rsplit(':').next().unwrap_or(&symbol).to_string(),
                name: c.description.clone(),
                market: market_name(&symbol, Some(&primary)),
                currency: c.currency.to_string(),
                symbol,
            });
        }
        Ok(results)
    }

    /// Price bars for a chart: regular trading hours only.
    async fn get_history(&self, symbol: &str, range: &str) -> Result<Vec<Bar>, String> {
        let client = self.need_client("Not connected to TWS or IB Gateway.")?;
        let contract = to_ibkr_contract(symbol).ok_or("IBKR feed doesn't know this market.")?;
        let r = history::range(range).ok_or("Unknown chart range.")?;
        let (duration, bar_size) = match r.id {
            "1D" => (1.days(), BarSize::Min5),
            "1W" => (1.weeks(), BarSize::Min30),
            "1M" => (1.months(), BarSize::Hour),
            "6M" => (6.months(), BarSize::Day),
            "1Y" => (1.years(), BarSize::Day),
            _ => (5.years(), BarSize::Week),
        };
        let contract = stock_contract(&contract);
        let request = client.historical_data(&contract, bar_size).duration(duration).what_to_show(WhatToShow::Trades).trading_hours(TradingHours::Regular).fetch();
        let data = match tokio::time::timeout(HISTORY_TIMEOUT, request).await {
            Err(_) => return Err("TWS didn't send the price history in time. Try again.".into()),
            Ok(Err(e)) => return history_error(&e).map(Err).unwrap_or(Ok(Vec::new())),
            Ok(Ok(d)) => d,
        };
        let bars: Vec<Bar> = data
            .bars
            .iter()
            .filter_map(|b| {
                let t = match &b.date {
                    BarTimestamp::DateTime(t) => (t.unix_timestamp_nanos() / 1_000_000) as i64,
                    BarTimestamp::Date(d) => utc_ms(d.year(), d.month() as u32, d.day() as u32, 12)?,
                };
                Some(Bar { t, o: b.open, h: b.high, l: b.low, c: b.close })
            })
            .collect();
        Ok(clean_bars(&bars))
    }

    /// Runs a market scan and returns its top rows with name, last price and change.
    async fn scan(&self, kind: &str, market: &str) -> Result<Vec<ScanRow>, String> {
        let client = self.need_client("Connect to TWS or IB Gateway to use Discover.")?;
        let code = scan_code(kind).ok_or("Unknown list.")?;
        let codes = self.location_codes(&client).await;
        let location = codes.get(market).cloned().ok_or("Unknown market.")?;
        let request = ibapi::scanner::ScannerSubscription {
            number_of_rows: Some(SCAN_ROWS),
            location_code: Some(location),
            above_price: Some(if market == "US" { 5.0 } else { 1.0 }),
            ..ibapi::scanner::ScannerSubscription::new("STK", code)
        };
        let scan_error = |e: &Error| {
            let (code, text) = code_of(e);
            let lower = text.to_lowercase();
            if code == 162 || lower.contains("subscri") || lower.contains("permission") {
                "Your IBKR account has no market data for this market, which scans need.".to_string()
            } else {
                format!("TWS couldn't run this scan: {}", if text.is_empty() { code.to_string() } else { text })
            }
        };
        let rows = tokio::time::timeout(SCAN_TIMEOUT, async {
            let mut sub = client.scanner_subscription(&request).await.map_err(|e| scan_error(&e))?;
            loop {
                match sub.next().await {
                    Some(Ok(SubscriptionItem::Data(rows))) => return Ok(rows),
                    Some(Ok(_)) => continue,
                    Some(Err(e)) => return Err(scan_error(&e)),
                    None => return Ok(Vec::new()),
                }
            }
        })
        .await
        .map_err(|_| "TWS didn't answer the scan in time. Try again in a moment.".to_string())??;
        let mut rows = rows;
        rows.sort_by_key(|r| r.rank);
        rows.truncate(SCAN_ROWS as usize);
        let lookups = rows.iter().map(|row| {
            let client = client.clone();
            let contract = con_id_contract(row.contract.contract_id, "SMART");
            async move {
                let (quote, info) = tokio::join!(Self::snapshot(&client, &contract), contract_info(&client, &contract));
                (quote, info)
            }
        });
        let looked_up = futures::future::join_all(lookups).await;
        Ok(rows
            .iter()
            .zip(looked_up)
            .map(|(row, ((last, close, delayed), info))| ScanRow {
                rank: row.rank as u32 + 1,
                symbol: scan_symbol(market, &row.contract.symbol.to_string()),
                name: info.and_then(|d| nice_company_name(&d.long_name)),
                currency: row.contract.currency.to_string(),
                price: last.or(close),
                change: change_pct(last, close),
                delayed,
            })
            .collect())
    }

    /// The option chain of one stock for one expiry: strikes near the price,
    /// calls and puts with quotes, greeks, volume and open interest, plus the
    /// stock's total option volume, open interest and volatility.
    async fn get_option_chain(&self, symbol: &str, expiry: Option<String>, known_price: Option<f64>) -> Result<Chain, String> {
        let client = self.need_client("Not connected to TWS.")?;
        let underlying = to_ibkr_contract(symbol).ok_or("IBKR feed doesn't know this market.")?;
        let params = self.option_params(&client, symbol, &underlying).await?;
        let now = now_ms();
        let expirations = future_expirations(&params.expirations, now);
        let chosen = match expiry {
            Some(e) if expirations.contains(&e) => e,
            _ => expirations.first().cloned().ok_or("No option expirations found for this stock.")?,
        };
        // The stock's price: the one the app already has, else a snapshot, a bar price or the last bar.
        let mut price = known_price.filter(|p| p.is_finite() && *p > 0.0);
        if price.is_none() {
            let (last, close, _) = Self::snapshot(&client, &con_id_contract(params.con_id, "SMART")).await;
            price = last.or(close);
        }
        if price.is_none() {
            price = self.state.lock().unwrap().bar_prices.get(symbol).copied();
        }
        if price.is_none() {
            price = self.get_history(symbol, "1D").await.ok().and_then(|b| b.last().map(|x| x.c));
        }
        let price = price.ok_or("No price for this stock right now, so the strikes near it can't be chosen.")?;
        let strikes = strikes_near(&params.strikes, price, 20, 0.2);

        // Quotes stream for a few seconds; each task collects one contract's ticks.
        let quotes: Arc<Mutex<Vec<(OptionQuote, bool, bool)>>> = Arc::new(Mutex::new(Vec::new())); // (quote, delayed, no data)
        let mut tasks = Vec::new();
        for strike in &strikes {
            for right in ["C", "P"] {
                let index = {
                    let mut q = quotes.lock().unwrap();
                    q.push((OptionQuote::empty(*strike, right), false, false));
                    q.len() - 1
                };
                let contract = Self::option_contract(&underlying, &chosen, *strike, right, &params.multiplier, Some(&params.trading_class));
                let (client, quotes) = (client.clone(), quotes.clone());
                tasks.push(tokio::spawn(async move {
                    let mut sub = match client.market_data(&contract).generic_ticks([101u16]).subscribe().await {
                        Ok(s) => s,
                        Err(e) => return mark_no_data(&quotes, index, &e),
                    };
                    while let Some(item) = sub.next().await {
                        match item {
                            Ok(SubscriptionItem::Data(t)) => option_tick(&mut quotes.lock().unwrap()[index], &t),
                            Ok(_) => {}
                            Err(e) => return mark_no_data(&quotes, index, &e),
                        }
                    }
                }));
            }
        }
        let stats: Arc<Mutex<ChainStats>> = Arc::default();
        {
            let (client, stats) = (client.clone(), stats.clone());
            let mut contract = stock_contract(&underlying);
            contract.contract_id = params.con_id;
            tasks.push(tokio::spawn(async move {
                let Ok(mut sub) = client.market_data(&contract).generic_ticks([100u16, 101, 104, 106]).subscribe().await else { return };
                while let Some(Ok(item)) = sub.next().await {
                    if let SubscriptionItem::Data(t) = item {
                        stats.lock().unwrap().apply(&t);
                    }
                }
            }));
        }
        tokio::time::sleep(Duration::from_millis(OPTION_QUOTE_MS)).await;
        for t in tasks {
            t.abort();
        }
        let quotes = quotes.lock().unwrap().clone();
        let delayed = quotes.iter().any(|q| q.1);
        let no_data = !quotes.is_empty() && quotes.iter().all(|q| q.2);
        let contracts: Vec<OptionQuote> = quotes
            .into_iter()
            .map(|q| q.0)
            .filter(|c| c.bid.is_some() || c.ask.is_some() || c.last.is_some() || c.model.is_some() || c.volume.is_some_and(|v| v > 0.0) || c.open_interest.is_some_and(|v| v > 0.0))
            .collect();
        if contracts.is_empty() {
            return Err(if no_data {
                "Your IBKR account has no options market data (for US options: the OPRA subscription).".into()
            } else if !strikes.is_empty() {
                "TWS sent no option prices. Option quotes need a market data subscription for options on your IBKR account (for US stocks: OPRA, in Client Portal under Settings → Market Data Subscriptions).".into()
            } else {
                "IBKR sent no option prices for this expiry. Try another one.".into()
            });
        }
        let st = stats.lock().unwrap().clone();
        Ok(Chain {
            symbol: symbol.into(),
            currency: underlying.currency.into(),
            price,
            multiplier: params.multiplier.parse().ok().filter(|m: &f64| *m > 0.0).unwrap_or(100.0),
            expirations,
            expiry: chosen,
            delayed,
            contracts,
            totals: ChainTotals { call_volume: st.call_volume, put_volume: st.put_volume, call_open_interest: st.call_oi, put_open_interest: st.put_oi },
            implied_volatility: st.iv,
            historical_volatility: st.hv,
            at: now_ms(),
        })
    }

    /// Sends one limit order. Only ever called from the proposal book's confirm.
    async fn submit_order(&self, o: OrderRequest) -> Result<i64, String> {
        let client = self.need_client("Not connected to TWS.")?;
        let contract = if o.kind == "option" {
            self.option_order_contract(&client, &o.symbol, o.legs.as_deref().unwrap_or(&[]), o.multiplier).await?
        } else {
            stock_contract(&to_ibkr_contract(&o.symbol).ok_or("IBKR feed doesn't know this market.")?)
        };
        let client = self.need_client("Not connected to TWS.")?;
        let order = Order {
            action: if o.side == "sell" { Action::Sell } else { Action::Buy },
            order_type: Some(ibapi::orders::OrderType::Limit),
            total_quantity: o.quantity,
            limit_price: Some(o.limit_price),
            tif: if o.tif == "GTC" { TimeInForce::GoodTillCanceled } else { TimeInForce::Day },
            account: o.account.clone(),
            order_ref: o.order_ref.clone(),
            outside_rth: false,
            transmit: true,
            ..Default::default()
        };
        let order_id = client.next_order_id();
        self.state.lock().unwrap().placed.insert(order_id);
        let mut sub = client.place_order(order_id, &contract, &order).await.map_err(|e| order_error_text(code_of(&e).0, &code_of(&e).1))?;
        // Statuses and errors for this order; the update stream reports them too.
        self.spawn_conn(move |feed, _, _| async move {
            while let Some(item) = sub.next().await {
                match item {
                    Ok(SubscriptionItem::Data(PlaceOrder::OrderStatus(st))) => feed.on_order_status(&st),
                    Ok(SubscriptionItem::Notice(n)) => feed.order_error(order_id, n.code, &n.message),
                    Ok(_) => {}
                    Err(e) => {
                        let (code, text) = code_of(&e);
                        if code != 0 {
                            feed.order_error(order_id, code, &text);
                        }
                        return;
                    }
                }
            }
        });
        Ok(order_id as i64)
    }

    /// Cancels an order this app sent; other orders are left alone.
    async fn cancel_order(&self, order_id: i64) -> Result<(), String> {
        let client = self.need_client("Not connected to TWS.")?;
        let id = i32::try_from(order_id).map_err(|_| "Unknown order.".to_string())?;
        if !self.state.lock().unwrap().placed.contains(&id) {
            return Err("This app didn't send that order.".into());
        }
        let mut sub = client.cancel_order(id).await.map_err(|e| code_of(&e).1)?;
        self.spawn_conn(move |feed, _, _| async move {
            while let Some(item) = sub.next().await {
                match item {
                    Ok(SubscriptionItem::Data(ibapi::orders::CancelOrder::OrderStatus(st))) => feed.on_order_status(&st),
                    Ok(_) => {}
                    Err(_) => return,
                }
            }
        });
        Ok(())
    }
}

/// 354/10089/10090/10091/10168: no market data subscription for options.
fn mark_no_data(quotes: &Mutex<Vec<(OptionQuote, bool, bool)>>, index: usize, e: &Error) {
    let (code, _) = code_of(e);
    if [354, 10089, 10090, 10091, 10168].contains(&code) {
        quotes.lock().unwrap()[index].2 = true;
    }
}

/// One tick for an option-chain quote.
fn option_tick(q: &mut (OptionQuote, bool, bool), t: &TickTypes) {
    if let TickTypes::OptionComputation(oc) = t {
        let field = i32::from(oc.tick_type);
        // Model values (13, delayed 83) are the steadiest; bid/ask/last ones fill in when there's no model.
        let model = field == 13 || field == 83;
        if field >= 80 {
            q.1 = true;
        }
        let c = &mut q.0;
        if !model && c.delta.is_some() {
            return;
        }
        let ok = |v: Option<f64>| v.filter(|x| x.is_finite() && x.abs() < 1e10);
        if let Some(iv) = ok(oc.implied_volatility).filter(|v| *v > 0.0) {
            c.iv = Some(iv);
        }
        if let Some(v) = ok(oc.delta) {
            c.delta = Some(v);
        }
        if let Some(v) = ok(oc.gamma) {
            c.gamma = Some(v);
        }
        if let Some(v) = ok(oc.vega) {
            c.vega = Some(v);
        }
        if let Some(v) = ok(oc.theta) {
            c.theta = Some(v);
        }
        if let Some(p) = ok(oc.option_price).filter(|p| model && *p > 0.0) {
            c.model = Some(p);
        }
        return;
    }
    let Some((field, value)) = tick_value(t) else { return };
    if !value.is_finite() || !(0.0..=1e12).contains(&value) {
        return;
    }
    if field >= 66 {
        q.1 = true;
    }
    let c = &mut q.0;
    let some = |v: f64| if v == 0.0 { None } else { Some(v) };
    match field {
        1 | 66 => c.bid = some(value),
        2 | 67 => c.ask = some(value),
        4 | 68 => c.last = some(value),
        9 | 75 if c.last.is_none() => c.last = some(value),
        8 | 74 => c.volume = Some(js_round(value)),
        27 | 28 | 22 => c.open_interest = Some(js_round(value)),
        _ => {}
    }
}

#[derive(Clone, Default)]
struct ChainStats {
    call_volume: Option<f64>,
    put_volume: Option<f64>,
    call_oi: Option<f64>,
    put_oi: Option<f64>,
    iv: Option<f64>,
    hv: Option<f64>,
}

impl ChainStats {
    fn apply(&mut self, t: &TickTypes) {
        let Some((field, value)) = tick_value(t) else { return };
        if !value.is_finite() || !(0.0..=1e12).contains(&value) {
            return;
        }
        match field {
            29 => self.call_volume = Some(js_round(value)),
            30 => self.put_volume = Some(js_round(value)),
            27 => self.call_oi = Some(js_round(value)),
            28 => self.put_oi = Some(js_round(value)),
            24 => self.iv = Some(value),
            23 => self.hv = Some(value),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dividends_and_order_errors() {
        assert_eq!(parse_dividends("0.83,0.92,20270115,0.23"), json!({ "past12": 0.83, "next12": 0.92, "nextDate": utc_ms(2027, 1, 15, 12), "nextAmount": 0.23 }));
        assert_eq!(parse_dividends(",,,"), json!({ "past12": null, "next12": null, "nextDate": null, "nextAmount": null }));
        assert_eq!(order_error_text(201, "Order rejected - reason: No trading permissions"), "IBKR rejected the order: No trading permissions");
        assert_eq!(order_error_text(321, "The API interface is currently in Read-Only mode."), "TWS is in Read-Only API mode. Turn it off under API settings to send orders.");
        assert_eq!(order_error_text(202, "x"), "The order was cancelled.");
        assert_eq!(order_error_text(110, ""), "IBKR error 110");
    }

    #[test]
    fn option_ticks_fill_a_quote() {
        use ibapi::contracts::tick_types::TickType;
        use ibapi::market_data::realtime::{TickPrice, TickSize};
        let mut q = (OptionQuote::empty(100.0, "C"), false, false);
        option_tick(&mut q, &TickTypes::Price(TickPrice { tick_type: TickType::from(66), price: 1.5, ..Default::default() }));
        option_tick(&mut q, &TickTypes::Price(TickPrice { tick_type: TickType::from(2), price: 1.6, ..Default::default() }));
        option_tick(&mut q, &TickTypes::Size(TickSize { tick_type: TickType::from(27), size: 120.4 }));
        assert_eq!((q.0.bid, q.0.ask, q.0.open_interest, q.1), (Some(1.5), Some(1.6), Some(120.0), true));
    }

    #[test]
    fn contracts_for_ibkr() {
        let c = stock_contract(&to_ibkr_contract("SIX:NESN").unwrap());
        assert_eq!((c.symbol.to_string(), c.primary_exchange.to_string(), c.currency.to_string()), ("NESN".into(), "EBS".into(), "CHF".into()));
        let o = IbkrFeed::option_contract(&to_ibkr_contract("AAPL").unwrap(), "20270115", 230.0, "P", "100", Some("AAPL"));
        assert_eq!((o.strike, o.right, o.multiplier), (Some(230.0), Some(OptionRight::Put), Some(100.0)));
        assert_eq!(o.last_trade_date_or_contract_month.unwrap().to_string(), "20270115");
    }

    /// Read-only check against a running TWS paper session:
    /// `FIRN_TWS_TEST=127.0.0.1:7497 cargo test -p firn-backend tws -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn tws_read_only() {
        let Ok(address) = std::env::var("FIRN_TWS_TEST") else { return };
        let (host, port) = address.split_once(':').unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let feed = IbkrFeed::new(tx, &["AAPL".into(), "SIX:NESN".into()], &json!({ "host": host, "port": port.parse::<u16>().unwrap(), "clientId": 27 }));
        feed.connect();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(40);
        let mut seen: BTreeMap<String, usize> = BTreeMap::new();
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(e)) = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await {
                let name = match &e {
                    FeedEvent::Status(s) => format!("status:{s}"),
                    FeedEvent::Trades(t) => format!("trades:{}", t.iter().map(|x| format!("{}={}{}", x.symbol, x.price, if x.delayed { "d" } else { "" })).collect::<Vec<_>>().join(",")),
                    FeedEvent::Reference { symbol, .. } => format!("reference:{symbol}"),
                    FeedEvent::Details(d) => format!("details:{}", d.keys().cloned().collect::<Vec<_>>().join(",")),
                    FeedEvent::Account(a) => format!("account:{}", a.len()),
                    FeedEvent::Portfolio(p) => format!("portfolio:{}", p.len()),
                    FeedEvent::Activity(a) => format!("activity:{}/{}", a.trades.len(), a.orders.len()),
                    other => format!("{other:?}"),
                };
                *seen.entry(name).or_default() += 1;
            }
        }
        for (k, n) in &seen {
            println!("{n:>4} × {k}");
        }
        assert!(seen.contains_key("status:live"));
        let bars = feed.get_history("AAPL", "1M").await;
        println!("history 1M: {:?}", bars.as_ref().map(|b| b.len()));
        let found = feed.search_symbols("nestle").await;
        println!("search: {:?}", found.as_ref().map(|r| r.iter().map(|x| x.symbol.clone()).collect::<Vec<_>>()));
        let scan = feed.scan("gainers", "US").await;
        println!("scan: {:?}", scan.as_ref().map(|r| r.iter().take(3).map(|x| (x.symbol.clone(), x.price)).collect::<Vec<_>>()));
        let chain = feed.get_option_chain("AAPL", None, None).await;
        println!("chain: {:?}", chain.as_ref().map(|c| (c.expiry.clone(), c.contracts.len())));
        feed.close();
    }
}
