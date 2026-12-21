//! Owns the watchlist, keeps it saved, and feeds it from the chosen price
//! feed; builds the portfolio, runs the market scans and option chains, and
//! gives the proposal book its trading context.
//!
//! Events (see `Event`): the watchlist or a price changed, the feed's
//! status, the portfolio, an alert, a fill, the end-of-day summary, and
//! order proposals or limits changing.

use crate::accountlog::{demo_account_log, record_value, total_account_value, Log};
use crate::activity::{describe_order_status, describe_order_type, Activity};
use crate::feed::{Feed, FeedEvent};
use crate::history::{self, Bar};
use crate::options::{chain_summary, Chain};
use crate::portfolio::{allocation, build_portfolio, Account, RawPosition};
use crate::scanner::{self, ScanRow};
use crate::scout::{self, horizon_days, pick_expiries, scout_context, shortlist};
use crate::stock::{normalize_alert, Stock};
use crate::storage::Storage;
use crate::summary::{build_summary, market_of_currency, market_of_symbol, summary_due, Notice};
use crate::symbol::{normalize_symbol, to_ibkr_contract, ORDER_SYMBOL, SYMBOL_PATTERN};
use crate::text::AlertEvent;
use crate::trading::guard::{is_paper_account, limits_from, normalize_limits, Ctx, Limits, Order, PriceRef, TradeAccount};
use crate::trading::proposals::{BookHost, OrderRequest, OrderStatus, Proposal, ProposalBook, Source};
use crate::util::{fmt_grouped, js_round, local_day, now_ms, to_number, to_text, MINUTE};
use async_trait::async_trait;
use futures::future::{BoxFuture, FutureExt, Shared};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio::task::JoinHandle;

const SAVE_INTERVAL_MS: i64 = 30_000;
const SCAN_CACHE_MS: i64 = 60_000;
const CHAIN_CACHE_MS: i64 = 60_000;

pub enum Event {
    /// The watchlist or a price changed: stock views.
    Updated(Vec<Value>),
    Status(String),
    Portfolio(Value),
    Alert(AlertEvent),
    /// A trade row that filled since the app connected.
    Fill(Value),
    Summary(Notice),
    /// getTrading(), plus `change: { what, proposal }` for proposal changes.
    Trading(Value),
}

pub type Listener = Arc<dyn Fn(&Event) + Send + Sync>;

/// Builds the feed for the demo flag and the IBKR settings.
pub type FeedFactory = Box<dyn Fn(UnboundedSender<FeedEvent>, &[String], &Value) -> Arc<dyn Feed> + Send + Sync>;

type SharedResult<T> = Shared<BoxFuture<'static, Result<T, String>>>;

struct State {
    stocks: Vec<Stock>,
    status: String,
    last_save: i64,
    feed: Option<Arc<dyn Feed>>,
    feed_gen: u64,
    pump: Option<JoinHandle<()>>,
    /// None until the feed has sent positions.
    raw_positions: Option<Vec<RawPosition>>,
    /// When the feed last sent positions (and so their prices).
    positions_at: i64,
    history_cache: HashMap<String, (i64, Vec<Bar>)>,
    accounts: Option<Vec<Account>>,
    activity: Option<Activity>,
    scan_cache: HashMap<String, (i64, SharedResult<Vec<ScanRow>>)>,
    chain_cache: HashMap<String, (i64, SharedResult<Chain>)>,
    /// Trade keys seen since connecting; None until the first list.
    known_fills: Option<HashSet<String>>,
    account_log: Log,
    account_log_saved: i64,
}

pub struct Manager {
    pub demo: bool,
    pub storage: Arc<Storage>,
    me: Weak<Manager>,
    state: Mutex<State>,
    proposals: ProposalBook,
    listeners: Mutex<Vec<Listener>>,
    factory: FeedFactory,
    summary_timer: Mutex<Option<JoinHandle<()>>>,
}

fn ok_err(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

impl Manager {
    pub fn new(demo: bool, storage: Arc<Storage>, factory: FeedFactory) -> Arc<Self> {
        let mut stocks = storage.load_watchlist();
        if demo && stocks.is_empty() {
            stocks = ["AAPL", "MSFT", "NVDA", "SIX:NESN"].iter().map(|s| Stock::new(s)).collect();
        }
        let account_log: Log = storage.get_value("accountLog").and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
        Arc::new_cyclic(|me| Manager {
            demo,
            storage: storage.clone(),
            me: me.clone(),
            state: Mutex::new(State {
                stocks,
                status: "connecting".into(),
                last_save: 0,
                feed: None,
                feed_gen: 0,
                pump: None,
                raw_positions: None,
                positions_at: 0,
                history_cache: HashMap::new(),
                accounts: None,
                activity: None,
                scan_cache: HashMap::new(),
                chain_cache: HashMap::new(),
                known_fills: None,
                account_log,
                account_log_saved: 0,
            }),
            proposals: ProposalBook::new(storage, demo, Box::new(now_ms)),
            listeners: Mutex::new(Vec::new()),
            factory,
            summary_timer: Mutex::new(None),
        })
    }

    pub fn on(&self, listener: Listener) {
        self.listeners.lock().unwrap().push(listener);
    }

    fn emit(&self, event: Event) {
        let listeners = self.listeners.lock().unwrap().clone();
        for l in listeners {
            l(&event);
        }
    }

    /// Connects the feed and starts the daily summary check.
    pub fn start(&self) {
        self.start_feed();
        let me = self.me.clone();
        *self.summary_timer.lock().unwrap() = Some(tokio::spawn(async move {
            let mut every = tokio::time::interval(std::time::Duration::from_secs(60));
            every.tick().await;
            loop {
                every.tick().await;
                let Some(m) = me.upgrade() else { return };
                m.check_summary(now_ms());
            }
        }));
    }

    pub fn stop(&self) {
        if let Some(t) = self.summary_timer.lock().unwrap().take() {
            t.abort();
        }
        let (feed, pump, log) = {
            let mut s = self.state.lock().unwrap();
            (s.feed.take(), s.pump.take(), s.account_log.clone())
        };
        if !self.demo {
            self.storage.set_value("accountLog", serde_json::to_value(log).unwrap());
        }
        if let Some(f) = feed {
            f.close();
        }
        if let Some(p) = pump {
            p.abort();
        }
        self.save();
    }

    fn feed(&self) -> Option<Arc<dyn Feed>> {
        self.state.lock().unwrap().feed.clone()
    }

    pub fn status(&self) -> String {
        self.state.lock().unwrap().status.clone()
    }

    // ---- Settings ------------------------------------------------------

    pub fn get_app_prefs(&self) -> Value {
        self.storage.get_app_prefs()
    }

    pub fn set_app_prefs(&self, changes: &Value) -> Value {
        self.storage.set_app_prefs(changes)
    }

    pub fn get_settings(&self) -> Value {
        let mut s = self.storage.get_settings();
        s["demo"] = Value::Bool(self.demo);
        s
    }

    /// `{ ibkr: { host, port, clientId } }`; invalid values keep the old ones. Reconnects.
    pub fn update_settings(&self, changes: &Value) -> Value {
        let mut ibkr = self.storage.get_settings()["ibkr"].clone();
        let input = &changes["ibkr"];
        if input.is_object() {
            let host = to_text(&input["host"]).trim().to_string();
            let int = |v: &Value| if v.is_null() { None } else { to_number(v).filter(|n| n.fract() == 0.0) };
            if !host.is_empty() {
                ibkr["host"] = json!(host);
            }
            if let Some(p) = int(&input["port"]).filter(|p| *p > 0.0 && *p < 65536.0) {
                ibkr["port"] = json!(p as i64);
            }
            if let Some(c) = int(&input["clientId"]).filter(|c| *c >= 0.0) {
                ibkr["clientId"] = json!(c as i64);
            }
        }
        self.storage.set_settings(json!({ "ibkr": ibkr }));
        self.start_feed();
        self.get_settings()
    }

    // ---- Watchlist -----------------------------------------------------

    pub fn get_stocks(&self) -> Vec<Value> {
        self.state.lock().unwrap().stocks.iter().map(Stock::to_view).collect()
    }

    pub fn add_stock(&self, input: &Value) -> Value {
        let symbol = normalize_symbol(&to_text(input));
        if !SYMBOL_PATTERN.is_match(&symbol) {
            return ok_err("Use a ticker like AAPL, or MARKET:TICKER like SIX:NESN.");
        }
        let feed = {
            let mut s = self.state.lock().unwrap();
            if s.stocks.iter().any(|x| x.symbol == symbol) {
                return ok_err(&format!("{symbol} is already on your list."));
            }
            s.stocks.push(Stock::new(&symbol));
            s.feed.clone()
        };
        if let Some(f) = feed {
            f.subscribe(&symbol);
        }
        self.changed();
        json!({ "ok": true })
    }

    pub fn remove_stock(&self, symbol: &str) {
        let feed = {
            let mut s = self.state.lock().unwrap();
            let before = s.stocks.len();
            s.stocks.retain(|x| x.symbol != symbol);
            if s.stocks.len() == before {
                return;
            }
            s.feed.clone()
        };
        if let Some(f) = feed {
            f.unsubscribe(symbol);
        }
        self.changed();
    }

    /// `alert`: { above, below, move, extremes } or null to clear.
    pub fn set_alert(&self, symbol: &str, alert: &Value) -> Value {
        let parse = |v: &Value| -> Option<f64> {
            match v {
                Value::Null => None,
                v if to_text(v).trim().is_empty() => None,
                v => Some(to_number(v).unwrap_or(f64::NAN)),
            }
        };
        let (a, b, m) = (parse(&alert["above"]), parse(&alert["below"]), parse(&alert["move"]));
        let extremes = alert["extremes"] == true;
        {
            let s = self.state.lock().unwrap();
            if !s.stocks.iter().any(|x| x.symbol == symbol) {
                return ok_err("That stock isn't on your list.");
            }
        }
        for v in [a, b].into_iter().flatten() {
            if !(v.is_finite() && v > 0.0) {
                return ok_err("Enter prices above zero.");
            }
        }
        if let Some(m) = m {
            if !(m.is_finite() && m > 0.0 && m < 100.0) {
                return ok_err("Enter a move between 0 and 100 percent.");
            }
        }
        if let (Some(a), Some(b)) = (a, b) {
            if b >= a {
                return ok_err("The low price must be below the high price.");
            }
        }
        let any = a.is_some() || b.is_some() || m.is_some() || extremes;
        let next = if any { normalize_alert(&json!({ "above": a, "below": b, "move": m, "extremes": extremes })) } else { None };
        {
            let mut s = self.state.lock().unwrap();
            if let Some(stock) = s.stocks.iter_mut().find(|x| x.symbol == symbol) {
                stock.set_alert(next);
            }
        }
        self.changed();
        json!({ "ok": true })
    }

    fn changed(&self) {
        self.save();
        self.emit(Event::Updated(self.get_stocks()));
    }

    fn save(&self) {
        let mut s = self.state.lock().unwrap();
        self.storage.save_watchlist(&s.stocks);
        s.last_save = now_ms();
    }

    // ---- History, search, scans ---------------------------------------

    fn source_name(&self) -> &'static str {
        if self.demo {
            "Demo data"
        } else {
            "Interactive Brokers"
        }
    }

    /// Price history for the chart, cached per range so switching back is instant.
    pub async fn get_history(&self, symbol: &str, range: &str) -> Value {
        match self.history_bars(symbol, range).await {
            Ok((bars, currency)) => json!({ "ok": true, "bars": bars, "range": range, "source": self.source_name(), "currency": currency }),
            Err(e) => ok_err(&e),
        }
    }

    pub async fn history_bars(&self, symbol: &str, range: &str) -> Result<(Vec<Bar>, Option<String>), String> {
        let r = history::range(range).ok_or("Unknown chart range.")?;
        let key = format!("{symbol}|{range}");
        let (feed, currency, cached, generation) = {
            let s = self.state.lock().unwrap();
            let stock = s.stocks.iter().find(|x| x.symbol == symbol).ok_or("That stock isn't on your list.")?;
            let cached = s.history_cache.get(&key).filter(|(at, _)| now_ms() - at < r.cache_ms).map(|(_, b)| b.clone());
            (s.feed.clone(), stock.currency.clone(), cached, s.feed_gen)
        };
        let feed = feed.filter(|f| f.caps().history).ok_or("This price feed has no price history.")?;
        if let Some(bars) = cached {
            return Ok((bars, currency));
        }
        let bars = feed.get_history(symbol, range).await?;
        let mut s = self.state.lock().unwrap();
        if s.feed_gen != generation {
            return Err("The price feed changed. Try again.".into());
        }
        s.history_cache.insert(key, (now_ms(), bars.clone()));
        Ok((bars, currency))
    }

    /// Finds stocks by ticker or company name, marking the ones already on the list.
    pub async fn search_symbols(&self, query: &Value) -> Value {
        let q = to_text(query).trim().to_string();
        if q.is_empty() || q.chars().count() > 40 {
            return json!({ "ok": true, "results": [] });
        }
        let Some(feed) = self.feed() else { return ok_err("Not connected yet.") };
        match feed.search_symbols(&q).await {
            Ok(results) => {
                let on_list = self.symbols_on_list();
                let results: Vec<Value> = results
                    .into_iter()
                    .take(12)
                    .map(|r| {
                        let mut v = serde_json::to_value(&r).unwrap();
                        v["onList"] = json!(on_list.contains(&r.symbol));
                        v
                    })
                    .collect();
                json!({ "ok": true, "results": results })
            }
            Err(e) => ok_err(&e),
        }
    }

    fn symbols_on_list(&self) -> HashSet<String> {
        self.state.lock().unwrap().stocks.iter().map(|s| s.symbol.clone()).collect()
    }

    /// Discover page: a market scan, cached for a minute per list and market
    /// because IBKR limits how often scanners may run.
    pub async fn scan_market(&self, kind: &str, market: &str) -> Value {
        if scanner::scan_code(kind).is_none() || !scanner::is_market(market) {
            return ok_err("Unknown list or market.");
        }
        let key = format!("{kind}|{market}");
        let (at, rows) = {
            let mut s = self.state.lock().unwrap();
            let Some(feed) = s.feed.clone().filter(|f| f.caps().scanner) else { return ok_err("Discover needs Interactive Brokers.") };
            let fresh = s.scan_cache.get(&key).filter(|(at, _)| now_ms() - at <= SCAN_CACHE_MS).cloned();
            match fresh {
                Some(entry) => entry,
                None => {
                    let (k, m) = (kind.to_string(), market.to_string());
                    let fut = async move { feed.scan(&k, &m).await }.boxed().shared();
                    let entry = (now_ms(), fut);
                    s.scan_cache.insert(key.clone(), entry.clone());
                    entry
                }
            }
        };
        match rows.await {
            Ok(rows) => {
                let on_list = self.symbols_on_list();
                let results: Vec<Value> = rows
                    .into_iter()
                    .filter(|r| r.symbol.is_some())
                    .map(|r| {
                        let listed = on_list.contains(r.symbol.as_deref().unwrap_or(""));
                        let mut v = serde_json::to_value(r).unwrap();
                        v["onList"] = json!(listed);
                        v
                    })
                    .collect();
                json!({ "ok": true, "at": at, "results": results })
            }
            Err(e) => {
                self.state.lock().unwrap().scan_cache.remove(&key); // let the next try run again
                ok_err(&e)
            }
        }
    }

    // ---- Portfolio -----------------------------------------------------

    pub fn get_portfolio(&self) -> Value {
        let s = self.state.lock().unwrap();
        self.portfolio_of(&s)
    }

    fn portfolio_of(&self, s: &State) -> Value {
        let caps = s.feed.as_ref().map(|f| f.caps()).unwrap_or_default();
        let accounts = s.accounts.clone().unwrap_or_default();
        let orders: Vec<Value> = s
            .activity
            .as_ref()
            .map(|a| a.orders.clone())
            .unwrap_or_default()
            .iter()
            .map(|o| {
                let mut v = serde_json::to_value(o).unwrap();
                v["orderText"] = json!(describe_order_type(o));
                v["statusText"] = json!(describe_order_status(&o.status));
                v
            })
            .collect();
        let activity = json!({
            "supported": caps.activity,
            "loaded": s.activity.is_some(),
            "trades": s.activity.as_ref().map(|a| a.trades.clone()).unwrap_or_default(),
            "orders": orders,
        });
        let raw = match (&s.raw_positions, caps.portfolio) {
            (Some(raw), true) => raw,
            _ => {
                return json!({ "supported": caps.portfolio, "loaded": false, "demo": self.demo, "positions": [], "totals": [], "baseTotal": null, "accounts": accounts, "activity": activity })
            }
        };
        let built = build_portfolio(raw, &accounts);
        json!({
            "supported": true, "loaded": true, "demo": self.demo, "accounts": accounts, "activity": activity,
            "positions": built.positions, "totals": built.totals, "baseTotal": built.base_total,
            "allocation": allocation(&built.positions, &accounts),
            "accountHistory": self.account_history(s),
        })
    }

    /// The account value log; the demo gets a made-up year.
    fn account_history(&self, s: &State) -> Value {
        if self.demo {
            return match total_account_value(s.accounts.as_deref().unwrap_or(&[])) {
                Some((currency, value)) => json!({ "currency": currency, "entries": demo_account_log(value, &local_day(now_ms()), 365) }),
                None => json!({ "currency": null, "entries": [] }),
            };
        }
        serde_json::to_value(&s.account_log).unwrap()
    }

    // ---- Option chains and the Scout ----------------------------------

    /// A stock's option chain for one expiry (the nearest when none is given),
    /// kept a minute because IBKR limits how many quotes may stream at once.
    pub async fn option_chain(&self, symbol: &Value, expiry: Option<&str>) -> Result<Chain, String> {
        let s_ = to_text(symbol).trim().to_uppercase();
        if !ORDER_SYMBOL.is_match(&s_) {
            return Err("Enter a stock symbol.".into());
        }
        let exp = expiry.filter(|e| e.len() == 8 && e.bytes().all(|b| b.is_ascii_digit())).map(String::from);
        let key = format!("{s_}|{}", exp.as_deref().unwrap_or("next"));
        let fut = {
            let mut st = self.state.lock().unwrap();
            let Some(feed) = st.feed.clone().filter(|f| f.caps().options) else { return Err("Option chains need Interactive Brokers.".into()) };
            match st.chain_cache.get(&key).filter(|(at, _)| now_ms() - at <= CHAIN_CACHE_MS) {
                Some((_, f)) => f.clone(),
                None => {
                    let known = st.stocks.iter().find(|x| x.symbol == s_).and_then(|x| x.price);
                    let (sym, e) = (s_.clone(), exp.clone());
                    let f = async move { feed.get_option_chain(&sym, e, known).await }.boxed().shared();
                    st.chain_cache.insert(key.clone(), (now_ms(), f.clone()));
                    f
                }
            }
        };
        let result = fut.await;
        if result.is_err() {
            self.state.lock().unwrap().chain_cache.remove(&key);
        }
        result
    }

    pub async fn get_option_chain(&self, symbol: &Value, expiry: &Value) -> Value {
        match self.option_chain(symbol, expiry.as_str()).await {
            Ok(chain) => {
                let mut v = serde_json::to_value(&chain).unwrap();
                v["summary"] = serde_json::to_value(chain_summary(&chain.contracts)).unwrap();
                json!({ "ok": true, "chain": v })
            }
            Err(e) => ok_err(&e),
        }
    }

    /// Options Scout: candidate trades for a view on a stock, priced from the
    /// chains nearest the horizon. maxRisk is in the account's base currency.
    pub async fn scout_options(&self, request: &Value) -> Value {
        let view = to_text(&request["view"]);
        if !scout::VIEWS.contains(&view.as_str()) {
            return ok_err("Choose up, down or sideways.");
        }
        let horizon = to_text(&request["horizon"]);
        let Some(days) = horizon_days(&horizon) else { return ok_err("Choose a time frame.") };
        let risk = to_number(&request["maxRisk"]).unwrap_or(f64::NAN);
        if !(risk > 0.0) {
            return ok_err("Enter the most you're willing to lose, above zero.");
        }
        let first = match self.option_chain(&request["symbol"], None).await {
            Ok(c) => c,
            Err(e) => return ok_err(&e),
        };
        let now = now_ms();
        let expiries = pick_expiries(&first.expirations, days, now);
        if expiries.is_empty() {
            return ok_err("No expiries near that time frame.");
        }
        let mut chains = Vec::new();
        for e in &expiries {
            if *e == first.expiry {
                chains.push(first.clone());
            } else if let Ok(c) = self.option_chain(&request["symbol"], Some(e)).await {
                chains.push(c);
            }
        }
        if chains.is_empty() {
            return ok_err("Couldn't load the option chains.");
        }
        // The budget is in the base currency; the options trade in the stock's.
        let account = self.trading_account();
        let currency = chains[0].currency.clone();
        let base = account.as_ref().and_then(|a| a.currency.clone());
        let rate = match &base {
            Some(b) if *b != currency => account.as_ref().and_then(|a| a.rate(&currency)).unwrap_or(f64::NAN),
            _ => 1.0,
        };
        if !(rate > 0.0) {
            return ok_err(&format!("Can't convert {} to {currency}.", base.as_deref().unwrap_or("undefined")));
        }
        let symbol = chains[0].symbol.clone();
        let shares_held: f64 = account.as_ref().map(|a| self.positions_of(&symbol, &a.id).iter().map(|p| p.quantity).sum()).unwrap_or(0.0);
        // Never suggest what the order limits would refuse.
        let limits = self.get_trading_limits();
        let room = limits.max_order_value.min(limits.max_day_value - self.proposals.sent_today()).max(0.0);
        let budget = risk.min(room);
        let budget_currency = base.clone().unwrap_or_else(|| currency.clone());
        let capped = (budget < risk).then(|| format!("Sized to {} {budget_currency}, what your order limits in Settings allow.", fmt_grouped(js_round(budget), 0, 3)));
        let candidates = if budget > 0.0 { shortlist(&chains, &view, budget / rate, shares_held, now, 6) } else { Vec::new() };
        let mut context = serde_json::to_value(scout_context(&chains[0], days)).unwrap();
        context["sharesHeld"] = json!(shares_held);
        context["expiries"] = json!(expiries);
        json!({
            "ok": true,
            "capped": capped,
            "request": { "symbol": symbol, "view": view, "horizon": horizon, "days": days, "maxRisk": budget, "baseCurrency": budget_currency },
            "context": context,
            "candidates": candidates,
        })
    }

    // ---- Trading ---------------------------------------------------------

    /// The account orders go to: the only one, or the only paper account among several.
    /// Trading hours of a market, from the first watchlist stock on it that has them.
    pub fn market_hours(&self, market: &str) -> Option<crate::sessions::Hours> {
        let s = self.state.lock().unwrap();
        s.stocks
            .iter()
            .filter(|stock| market_of_symbol(&stock.symbol) == market)
            .find_map(|stock| stock.details.as_ref().and_then(|d| serde_json::from_value(d["hours"].clone()).ok()))
    }

    pub fn trading_account(&self) -> Option<Account> {
        let s = self.state.lock().unwrap();
        trading_account_of(s.accounts.as_deref().unwrap_or(&[]))
    }

    /// Positions in the same stock as an app symbol, in one account.
    fn positions_of(&self, symbol: &str, account_id: &str) -> Vec<RawPosition> {
        let Some(contract) = to_ibkr_contract(symbol) else { return Vec::new() };
        let dotted = |s: &str| s.replacen(' ', ".", 1);
        let s = self.state.lock().unwrap();
        s.raw_positions
            .iter()
            .flatten()
            .filter(|p| p.account == account_id && p.sec_type == "STK" && p.currency == contract.currency && dotted(&p.symbol) == dotted(&contract.symbol))
            .cloned()
            .collect()
    }

    /// The trading account's base currency, or None before IBKR reports it.
    pub fn base_currency(&self) -> Option<String> {
        self.trading_account().and_then(|a| a.currency)
    }

    /// An amount in the account's base currency; unchanged when no rate is known.
    pub fn to_base(&self, value: f64, currency: Option<&str>) -> f64 {
        let Some(account) = self.trading_account() else { return value };
        match (account.currency.as_deref(), currency) {
            (Some(base), Some(c)) if base != c => account.rate(c).filter(|r| *r > 0.0).map(|r| value * r).unwrap_or(value),
            _ => value,
        }
    }

    pub fn get_trading_limits(&self) -> Limits {
        limits_from(&self.storage.get_value("tradingLimits").unwrap_or(Value::Null))
    }

    pub fn set_trading_limits(&self, changes: &Value) -> Value {
        let limits = normalize_limits(changes, &self.get_trading_limits());
        self.storage.set_value("tradingLimits", serde_json::to_value(limits).unwrap());
        let trading = self.get_trading();
        self.emit(Event::Trading(trading.clone()));
        trading
    }

    pub fn get_trading(&self) -> Value {
        let account = self.trading_account();
        json!({
            "supported": self.feed().is_some_and(|f| f.caps().orders),
            "demo": self.demo,
            "limits": self.get_trading_limits(),
            "account": account.map(|a| json!({ "id": a.id, "currency": a.currency, "paper": is_paper_account(Some(&a.id)) })),
            "sentToday": self.proposals.sent_today(),
            "proposals": self.proposals.all(self),
        })
    }

    /// A source (Claude, the Scout, the DayTrader) proposes an order. Nothing is sent.
    pub async fn propose_order(&self, kind: &str, name: &str, input: &Value) -> Value {
        match self.proposals.propose(self, Source { kind: kind.into(), name: name.into() }, input).await {
            Ok(p) => json!({ "ok": true, "proposal": p }),
            Err(e) => e,
        }
    }

    /// The user confirmed a ticket.
    pub async fn confirm_proposal(&self, id: &str) -> Value {
        match self.proposals.confirm(self, id).await {
            Ok(p) => json!({ "ok": true, "proposal": p }),
            Err(e) => e,
        }
    }

    pub fn decline_proposal(&self, id: &str) -> Value {
        match self.proposals.decline(self, id) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => e,
        }
    }

    pub async fn cancel_proposal(&self, id: &str) -> Value {
        match self.proposals.cancel(self, id).await {
            Ok(()) => json!({ "ok": true }),
            Err(e) => e,
        }
    }

    pub fn proposal(&self, id: &str) -> Option<Proposal> {
        self.proposals.get(id)
    }

    // ---- The feed --------------------------------------------------------

    fn start_feed(&self) {
        let settings = self.storage.get_settings();
        let (tx, mut rx) = unbounded_channel();
        let (old_feed, old_pump, generation) = {
            let mut s = self.state.lock().unwrap();
            for stock in &mut s.stocks {
                stock.error = None;
            }
            let symbols: Vec<String> = s.stocks.iter().map(|x| x.symbol.clone()).collect();
            let feed = (self.factory)(tx, &symbols, &settings["ibkr"]);
            s.feed_gen += 1;
            s.raw_positions = None;
            s.accounts = None;
            s.activity = None;
            s.known_fills = None;
            s.history_cache.clear();
            s.scan_cache.clear();
            s.chain_cache.clear();
            (s.feed.replace(feed), s.pump.take(), s.feed_gen)
        };
        if let Some(f) = old_feed {
            f.close();
        }
        if let Some(p) = old_pump {
            p.abort();
        }
        self.emit(Event::Portfolio(self.get_portfolio()));
        let me = self.me.clone();
        let pump = tokio::spawn(async move {
            while let Some(event) = rx.recv().await {
                let Some(m) = me.upgrade() else { return };
                if m.state.lock().unwrap().feed_gen != generation {
                    return;
                }
                m.apply(event);
            }
        });
        let feed = {
            let mut s = self.state.lock().unwrap();
            s.pump = Some(pump);
            s.feed.clone()
        };
        if let Some(f) = feed {
            f.connect();
        }
        self.emit(Event::Updated(self.get_stocks()));
    }

    fn apply(&self, event: FeedEvent) {
        match event {
            FeedEvent::Status(state) => {
                self.state.lock().unwrap().status = state.clone();
                self.emit(Event::Status(state));
            }
            FeedEvent::Trades(trades) => self.apply_trades(trades),
            FeedEvent::SymbolError { symbol, message } => {
                let found = self.with_stock(&symbol, |s| s.error = Some(message));
                if found {
                    self.emit(Event::Updated(self.get_stocks()));
                }
            }
            FeedEvent::Reference { symbol, prev_close } => {
                if self.with_stock(&symbol, |s| s.set_prev_close(prev_close)) {
                    self.emit(Event::Updated(self.get_stocks()));
                }
            }
            FeedEvent::Details(by_symbol) => {
                {
                    let mut s = self.state.lock().unwrap();
                    for stock in &mut s.stocks {
                        if let Some(d) = by_symbol.get(&stock.symbol).filter(|d| !d.is_null()) {
                            stock.details = Some(d.clone());
                        }
                    }
                }
                self.emit(Event::Updated(self.get_stocks()));
            }
            FeedEvent::Account(accounts) => {
                self.record_account_value(&accounts);
                let portfolio = {
                    let mut s = self.state.lock().unwrap();
                    s.accounts = Some(accounts);
                    s.raw_positions.is_some().then(|| self.portfolio_of(&s))
                };
                if let Some(p) = portfolio {
                    self.emit(Event::Portfolio(p));
                }
            }
            FeedEvent::OrderStatus { order_id, status, filled, avg_price } => {
                self.proposals.update(self, &OrderStatus { order_id, status, filled: Some(filled), avg_price: Some(avg_price) });
            }
            FeedEvent::OrderError { order_id, message } => self.proposals.fail(self, order_id, &message),
            FeedEvent::Activity(activity) => {
                let fills = self.notice_fills(&activity);
                self.state.lock().unwrap().activity = Some(activity);
                for f in fills {
                    self.emit(Event::Fill(f));
                }
                self.emit(Event::Portfolio(self.get_portfolio()));
            }
            FeedEvent::Portfolio(positions) => {
                {
                    let mut s = self.state.lock().unwrap();
                    s.raw_positions = Some(positions);
                    s.positions_at = now_ms();
                }
                self.emit(Event::Portfolio(self.get_portfolio()));
            }
        }
    }

    fn with_stock(&self, symbol: &str, f: impl FnOnce(&mut Stock)) -> bool {
        let mut s = self.state.lock().unwrap();
        match s.stocks.iter_mut().find(|x| x.symbol == symbol) {
            Some(stock) => {
                f(stock);
                true
            }
            None => false,
        }
    }

    fn apply_trades(&self, trades: Vec<crate::stock::Trade>) {
        let mut alerts = Vec::new();
        let (changed, due) = {
            let mut s = self.state.lock().unwrap();
            let mut changed = false;
            for t in &trades {
                if let Some(stock) = s.stocks.iter_mut().find(|x| x.symbol == t.symbol) {
                    for (kind, threshold) in stock.update(t) {
                        alerts.push(AlertEvent {
                            symbol: stock.symbol.clone(),
                            kind,
                            threshold,
                            price: stock.price.unwrap_or(0.0),
                            currency: stock.currency.clone(),
                            day_change: stock.day_change(),
                        });
                    }
                    changed = true;
                }
            }
            (changed, now_ms() - s.last_save > SAVE_INTERVAL_MS)
        };
        for a in alerts {
            self.emit(Event::Alert(a));
        }
        if !changed {
            return;
        }
        self.emit(Event::Updated(self.get_stocks()));
        // Prices change constantly; write them to disk at most every 30 s.
        if due {
            self.save();
        }
    }

    /// New fills since the app connected. The first list only sets the
    /// baseline, so restarting doesn't replay old trades. Keyed by order and
    /// size, so later partial fills report the new total.
    fn notice_fills(&self, activity: &Activity) -> Vec<Value> {
        let keys: Vec<String> = activity.trades.iter().map(|t| format!("{}|{}", t.key, crate::util::js_num(t.shares))).collect();
        let mut s = self.state.lock().unwrap();
        let Some(known) = s.known_fills.as_mut() else {
            s.known_fills = Some(keys.into_iter().collect());
            return Vec::new();
        };
        let mut fills = Vec::new();
        for (t, k) in activity.trades.iter().zip(keys) {
            if known.insert(k) {
                fills.push(serde_json::to_value(t).unwrap());
            }
        }
        fills
    }

    /// Keeps one account value per day; written to disk at most every 10 minutes.
    fn record_account_value(&self, accounts: &[Account]) {
        let Some((currency, value)) = total_account_value(accounts) else { return };
        if self.demo {
            return;
        }
        let now = now_ms();
        let day = local_day(now);
        let save = {
            let mut s = self.state.lock().unwrap();
            // A change of base currency starts a new log rather than mixing currencies.
            let entries = if s.account_log.currency.as_deref() == Some(currency.as_str()) { s.account_log.entries.clone() } else { Vec::new() };
            let is_new_day = entries.last().is_none_or(|e| e.day != day);
            s.account_log = Log { currency: Some(currency), entries: record_value(&entries, &day, value) };
            if is_new_day || now - s.account_log_saved > 10 * MINUTE {
                s.account_log_saved = now;
                Some(s.account_log.clone())
            } else {
                None
            }
        };
        if let Some(log) = save {
            self.storage.set_value("accountLog", serde_json::to_value(log).unwrap());
        }
    }

    /// Sends the end-of-day summary once, after the last followed market closes.
    pub fn check_summary(&self, now: i64) {
        let (keys, hours, stocks, accounts) = {
            let s = self.state.lock().unwrap();
            if s.feed.is_none() {
                return;
            }
            let mut keys: Vec<String> = s.stocks.iter().map(|x| market_of_symbol(&x.symbol)).collect();
            for p in s.raw_positions.iter().flatten() {
                if let Some(k) = (p.sec_type == "STK").then(|| market_of_currency(&p.currency)).flatten() {
                    keys.push(k.to_string());
                }
            }
            let mut hours = HashMap::new();
            for stock in &s.stocks {
                let key = market_of_symbol(&stock.symbol);
                if hours.contains_key(&key) {
                    continue;
                }
                if let Some(h) = stock.details.as_ref().and_then(|d| serde_json::from_value(d["hours"].clone()).ok()) {
                    hours.insert(key, h);
                }
            }
            let stocks: Vec<(String, Option<f64>)> = s.stocks.iter().map(|x| (x.symbol.clone(), x.day_change())).collect();
            (keys, hours, stocks, s.accounts.clone().unwrap_or_default())
        };
        let last = self.storage.get_value("lastSummaryDay").map(|v| to_text(&v));
        if !summary_due(now, &keys, &hours, last.as_deref(), 5 * MINUTE) {
            return;
        }
        self.storage.set_value("lastSummaryDay", json!(local_day(now)));
        if let Some(summary) = build_summary(&stocks, &accounts) {
            self.emit(Event::Summary(summary));
        }
    }

    async fn stock_context(&self, symbol: &str) -> Ctx {
        let account = self.trading_account();
        let positions = account.as_ref().map(|a| self.positions_of(symbol, &a.id)).unwrap_or_default();
        let s = self.state.lock().unwrap();
        let stock = s.stocks.iter().find(|x| x.symbol == symbol);
        let price = match stock.and_then(|x| x.price.filter(|p| *p != 0.0).map(|p| (p, x))) {
            Some((p, x)) => Some(PriceRef { value: p, currency: x.currency.clone(), updated_at: x.updated_at.unwrap_or(0) }),
            // A position's price is as fresh as the feed's last positions, so a stale one fails the check.
            None => positions
                .first()
                .and_then(|p| p.price.filter(|v| *v != 0.0).map(|v| PriceRef { value: v, currency: Some(p.currency.clone()), updated_at: s.positions_at })),
        };
        let mut ctx = Ctx::new(limits_from(&self.storage.get_value("tradingLimits").unwrap_or(Value::Null)));
        ctx.account = account.map(|a| TradeAccount { id: a.id.clone(), currency: a.currency.clone(), rates: a.rates.clone().unwrap_or_default() });
        ctx.price = price;
        ctx.held = positions.iter().map(|p| p.quantity).sum();
        ctx.allowed = stock.is_some() || !positions.is_empty();
        ctx
    }
}

fn trading_account_of(accounts: &[Account]) -> Option<Account> {
    let with_id: Vec<&Account> = accounts.iter().filter(|a| !a.id.is_empty()).collect();
    if with_id.len() <= 1 {
        return with_id.first().map(|a| (*a).clone());
    }
    let paper: Vec<&&Account> = with_id.iter().filter(|a| is_paper_account(Some(&a.id))).collect();
    Some(if paper.len() == 1 { (**paper[0]).clone() } else { with_id[0].clone() })
}

#[async_trait]
impl BookHost for Manager {
    async fn context(&self, order: &Order) -> Ctx {
        let mut ctx = self.stock_context(&order.symbol).await;
        if !order.is_option() {
            return ctx;
        }
        let legs = order.legs.clone().unwrap_or_default();
        let expiry = legs.first().map(|l| l.expiry.clone());
        // A chain for another expiry (the feed falls back to the nearest) must not price these legs.
        let chain = self.option_chain(&json!(order.symbol), expiry.as_deref()).await.ok().filter(|c| Some(&c.expiry) == expiry.as_ref());
        ctx.price = None;
        ctx.quotes = chain.as_ref().map(|c| {
            legs.iter()
                .map(|l| c.contracts.iter().find(|q| q.strike == l.strike && q.right == l.right).map(|q| (q.bid.unwrap_or(0.0), q.ask.unwrap_or(0.0))))
                .collect()
        });
        ctx.quotes_at = chain.as_ref().map(|c| c.at).unwrap_or(0);
        ctx.currency = chain.as_ref().map(|c| c.currency.clone()).or_else(|| to_ibkr_contract(&order.symbol).map(|c| c.currency.to_string()));
        ctx.multiplier = chain.as_ref().map(|c| c.multiplier).unwrap_or(100.0);
        ctx
    }

    fn can_trade(&self) -> bool {
        self.feed().is_some_and(|f| f.caps().orders)
    }

    async fn submit_order(&self, request: OrderRequest) -> Result<i64, String> {
        let feed = self.feed().ok_or("Not connected to a broker that can take orders.")?;
        feed.submit_order(request).await
    }

    async fn cancel_order(&self, order_id: i64) -> Result<(), String> {
        let feed = self.feed().ok_or("Not connected to the broker.")?;
        feed.cancel_order(order_id).await
    }

    fn changed(&self, what: &str, proposal: Option<&Proposal>) {
        let mut trading = self.get_trading();
        trading["change"] = json!({ "what": what, "proposal": proposal });
        self.emit(Event::Trading(trading));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::feed::demo::DemoFeed;
    use std::time::Duration;

    fn demo_manager() -> Arc<Manager> {
        let storage = Arc::new(Storage::memory(json!({})));
        Manager::new(true, storage, Box::new(|tx, symbols, _| DemoFeed::new(tx, symbols) as Arc<dyn Feed>))
    }

    fn recorder(m: &Manager) -> Arc<Mutex<Vec<String>>> {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        m.on(Arc::new(move |e| {
            let name = match e {
                Event::Updated(_) => "updated".to_string(),
                Event::Status(s) => format!("status:{s}"),
                Event::Portfolio(p) => format!("portfolio:{}", p["loaded"]),
                Event::Alert(_) => "alert".into(),
                Event::Fill(_) => "fill".into(),
                Event::Summary(_) => "summary".into(),
                Event::Trading(t) => format!("trading:{}", t["change"]["what"].as_str().unwrap_or("")),
            };
            s.lock().unwrap().push(name);
        }));
        seen
    }

    #[tokio::test]
    async fn demo_watchlist_prices_and_portfolio() {
        let m = demo_manager();
        let seen = recorder(&m);
        m.start();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(m.status(), "demo");
        let stocks = m.get_stocks();
        assert_eq!(stocks.len(), 4);
        assert!(stocks.iter().all(|s| s["price"].is_number() && s["prevClose"].is_number()));
        assert!(stocks[0]["details"]["company"]["name"].is_string());
        let p = m.get_portfolio();
        assert_eq!(p["loaded"], true);
        assert_eq!(p["positions"].as_array().unwrap().len(), 5);
        assert_eq!(p["baseTotal"]["currency"], "USD");
        assert_eq!(p["activity"]["orders"][0]["orderText"], "Limit 215.00");
        assert!(p["accountHistory"]["entries"].as_array().unwrap().len() > 200);
        assert!(p["allocation"]["byIndustry"].is_array());
        let seen = seen.lock().unwrap().clone();
        assert!(seen.contains(&"status:demo".to_string()) && seen.contains(&"updated".to_string()) && seen.contains(&"portfolio:true".to_string()));
        m.stop();
    }

    #[tokio::test]
    async fn adds_removes_and_alerts() {
        let m = demo_manager();
        m.start();
        assert_eq!(m.add_stock(&json!(" amd ")), json!({ "ok": true }));
        assert_eq!(m.add_stock(&json!("AMD"))["error"], "AMD is already on your list.");
        assert!(m.add_stock(&json!("not a symbol!"))["error"].as_str().unwrap().starts_with("Use a ticker"));
        assert_eq!(m.storage.load_watchlist().len(), 5);
        assert_eq!(m.set_alert("AMD", &json!({ "above": "", "below": "-1" }))["error"], "Enter prices above zero.");
        assert_eq!(m.set_alert("AMD", &json!({ "above": 100, "below": 120 }))["error"], "The low price must be below the high price.");
        assert_eq!(m.set_alert("AMD", &json!({ "move": 150 }))["error"], "Enter a move between 0 and 100 percent.");
        assert_eq!(m.set_alert("AMD", &json!({ "above": "200", "extremes": true })), json!({ "ok": true }));
        assert_eq!(m.get_stocks()[4]["alert"], json!({ "above": 200.0, "below": null, "move": null, "extremes": true }));
        assert_eq!(m.set_alert("ZZZ", &json!(null))["error"], "That stock isn't on your list.");
        m.remove_stock("AMD");
        assert_eq!(m.get_stocks().len(), 4);
        m.stop();
    }

    #[tokio::test]
    async fn history_search_scan_chain_and_settings() {
        let m = demo_manager();
        m.start();
        let h = m.get_history("AAPL", "1M").await;
        assert_eq!((h["ok"].as_bool(), h["bars"].as_array().map(|b| b.len()), h["source"].as_str()), (Some(true), Some(150), Some("Demo data")));
        assert_eq!(m.get_history("AAPL", "2D").await["error"], "Unknown chart range.");
        assert_eq!(m.get_history("ZZZ", "1D").await["error"], "That stock isn't on your list.");
        let found = m.search_symbols(&json!("apple")).await;
        assert_eq!(found["results"][0]["symbol"], "AAPL");
        assert_eq!(found["results"][0]["onList"], true);
        assert_eq!(m.search_symbols(&json!("")).await["results"], json!([]));
        let scan = m.scan_market("gainers", "US").await;
        assert_eq!(scan["ok"], true);
        assert!(scan["results"].as_array().unwrap().iter().any(|r| r["symbol"] == "AAPL" && r["onList"] == true));
        assert_eq!(m.scan_market("best", "US").await["error"], "Unknown list or market.");
        let chain = m.get_option_chain(&json!("aapl"), &Value::Null).await;
        assert_eq!(chain["ok"], true);
        assert!(chain["chain"]["summary"]["callVolume"].as_f64().unwrap() > 0.0);
        assert_eq!(m.get_option_chain(&json!("bad symbol"), &Value::Null).await["error"], "Enter a stock symbol.");
        let s = m.update_settings(&json!({ "ibkr": { "host": " 10.0.0.2 ", "port": "4002", "clientId": -1 } }));
        assert_eq!(s, json!({ "ibkr": { "host": "10.0.0.2", "port": 4002, "clientId": 17 }, "demo": true }));
        m.stop();
    }

    #[tokio::test]
    async fn trading_in_the_demo() {
        let m = demo_manager();
        let seen = recorder(&m);
        m.start();
        tokio::time::sleep(Duration::from_millis(100)).await;
        let t = m.get_trading();
        assert_eq!((t["supported"].as_bool(), t["account"]["paper"].as_bool(), t["limits"]["enabled"].as_bool()), (Some(true), Some(true), Some(false)));
        let price = m.get_stocks()[0]["price"].as_f64().unwrap();
        let order = json!({ "symbol": "AAPL", "side": "buy", "quantity": 1, "limitPrice": (price * 1.001 * 100.0).round() / 100.0 });
        let refused = m.propose_order("assistant", "Claude", &order).await;
        assert!(refused["problems"][0].as_str().unwrap().contains("turned off"));
        m.set_trading_limits(&json!({ "enabled": true }));
        let proposed = m.propose_order("assistant", "Claude", &order).await;
        assert_eq!(proposed["ok"], true, "{proposed}");
        let id = proposed["proposal"]["id"].as_str().unwrap().to_string();
        let sent = m.confirm_proposal(&id).await;
        assert_eq!(sent["ok"], true, "{sent}");
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(m.proposal(&id).unwrap().status, "working");
        let seen = seen.lock().unwrap().clone();
        for what in ["trading:", "trading:proposed", "trading:sending", "trading:sent", "trading:working"] {
            assert!(seen.contains(&what.to_string()), "{what} in {seen:?}");
        }
        let scout = m.scout_options(&json!({ "symbol": "AAPL", "view": "up", "horizon": "1M", "maxRisk": 5000 })).await;
        assert_eq!(scout["ok"], true, "{scout}");
        assert_eq!(scout["request"]["maxRisk"], 1000.0, "capped to the order limit");
        assert!(scout["capped"].as_str().unwrap().starts_with("Sized to 1,000 USD"));
        assert!(!scout["candidates"].as_array().unwrap().is_empty());
        assert_eq!(m.scout_options(&json!({ "view": "maybe" })).await["error"], "Choose up, down or sideways.");
        // Legs on an expiry the chain doesn't list get no quotes, so the price check fails.
        let c = &scout["candidates"][0];
        let mut legs = c["legs"].clone();
        for l in legs.as_array_mut().unwrap() {
            l["expiry"] = json!("20991231");
        }
        let odd = json!({ "kind": "option", "symbol": "AAPL", "strategy": c["strategy"], "quantity": 1, "limitPrice": c["net"], "legs": legs });
        let r = m.propose_order("assistant", "Options Scout", &odd).await;
        assert!(r["problems"].as_array().unwrap().iter().any(|p| p.as_str().unwrap().starts_with("No recent option prices")), "{r}");
        m.stop();
    }
}
