//! The DayTrader: on a timer, asks a brain about each stock in the mandate,
//! runs the answer through the risk gate, and sends what passes as paper
//! limit orders through the same proposal book and guard as every other
//! order, then confirms them itself (the mandate is the user's approval).
//! It tracks the positions it opened from its own fills, stops at the daily
//! loss limit, and closes everything before the market closes.

use super::brains::Brain;
use super::indicators::{indicators, Bar, BarBuilder};
use super::mandate::{normalize_mandate, parse_decision, vet_decision, with_defaults, GateCtx, GateOrder, Mandate, Verdict};
use crate::manager::Manager;
use crate::sessions::Hours;
use crate::storage::Storage;
use crate::summary::{close_time, market_of_symbol, open_time};
use crate::util::{hhmm_utc, iso, local_day, now_ms, round2, round_to};
use async_trait::async_trait;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::task::JoinHandle;

const FINAL: [&str; 5] = ["filled", "cancelled", "failed", "declined", "expired"];
const LOG_KEEP: usize = 300;

/// What the DayTrader needs from the app: prices, history and the proposal book.
#[async_trait]
pub trait Market: Send + Sync {
    fn stocks(&self) -> Vec<Value>;
    fn trading(&self) -> Value;
    async fn history(&self, symbol: &str, range: &str) -> Value;
    fn base_currency(&self) -> Option<String>;
    fn to_base(&self, value: f64, currency: Option<&str>) -> f64;
    async fn propose(&self, name: &str, input: &Value) -> Value;
    async fn confirm(&self, id: &str) -> Value;
    async fn cancel(&self, id: &str);
    fn market_hours(&self, market: &str) -> Option<Hours>;
}

#[async_trait]
impl Market for Manager {
    fn stocks(&self) -> Vec<Value> {
        self.get_stocks()
    }
    fn trading(&self) -> Value {
        self.get_trading()
    }
    async fn history(&self, symbol: &str, range: &str) -> Value {
        self.get_history(symbol, range).await
    }
    fn base_currency(&self) -> Option<String> {
        Manager::base_currency(self)
    }
    fn to_base(&self, value: f64, currency: Option<&str>) -> f64 {
        Manager::to_base(self, value, currency)
    }
    async fn propose(&self, name: &str, input: &Value) -> Value {
        self.propose_order("bot", name, input).await
    }
    async fn confirm(&self, id: &str) -> Value {
        self.confirm_proposal(id).await
    }
    async fn cancel(&self, id: &str) {
        self.cancel_proposal(id).await;
    }
    fn market_hours(&self, market: &str) -> Option<Hours> {
        Manager::market_hours(self, market)
    }
}

pub enum DayTraderEvent {
    Change(Value),
    Stopped { reason: String, review: Value },
}

pub type BrainFor = Box<dyn Fn(&Mandate) -> Result<Brain, String> + Send + Sync>;

struct Book {
    bars: BarBuilder,
    shares: i64,
    avg_cost: f64,
    realized: f64,
    currency: Option<String>,
    pending_id: Option<String>,
    pending_since: i64,
}

struct Tracked {
    symbol: String,
    side: String,
    seen: f64,
}

#[derive(Default)]
struct State {
    running: bool,
    mandate: Option<Mandate>,
    brain: Option<Brain>,
    books: Vec<(String, Book)>,
    orders: HashMap<String, Tracked>,
    log: Vec<Value>,
    trades: (Option<String>, i64),
    review: Value,
    timer: Option<JoinHandle<()>>,
    busy: bool,
    failures: u32,
    next_at: Option<i64>,
    stop_reason: Option<String>,
    started_at: Option<i64>,
    stopping: bool,
}

impl State {
    fn book(&mut self, symbol: &str) -> Option<&mut Book> {
        self.books.iter_mut().find(|(s, _)| s == symbol).map(|(_, b)| b)
    }
}

struct Session {
    open: bool,
    closing: bool,
    minutes_to_close: Option<i64>,
    day_start: i64,
}

pub struct DayTrader {
    me: Weak<DayTrader>,
    market: Arc<dyn Market>,
    storage: Arc<Storage>,
    brain_for: BrainFor,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    /// False in the demo: the market is always open.
    market_hours: bool,
    /// False in tests: cycles run only when asked.
    timers: bool,
    send: Arc<dyn Fn(DayTraderEvent) + Send + Sync>,
    state: Mutex<State>,
}

impl DayTrader {
    pub fn new(market: Arc<dyn Market>, storage: Arc<Storage>, brain_for: BrainFor, market_hours: bool, send: Arc<dyn Fn(DayTraderEvent) + Send + Sync>) -> Arc<Self> {
        Self::build(market, storage, brain_for, market_hours, send, Box::new(now_ms), true)
    }

    fn build(
        market: Arc<dyn Market>,
        storage: Arc<Storage>,
        brain_for: BrainFor,
        market_hours: bool,
        send: Arc<dyn Fn(DayTraderEvent) + Send + Sync>,
        now: Box<dyn Fn() -> i64 + Send + Sync>,
        timers: bool,
    ) -> Arc<Self> {
        let log = storage.get_value("daytraderLog").and_then(|v| v.as_array().cloned()).unwrap_or_default();
        let trades = storage.get_value("daytraderTrades").map(|t| (t["day"].as_str().map(String::from), t["count"].as_i64().unwrap_or(0))).unwrap_or((None, 0));
        let review = storage.get_value("daytraderReview").unwrap_or(Value::Null);
        Arc::new_cyclic(|me| DayTrader {
            me: me.clone(),
            market,
            storage,
            brain_for,
            now,
            market_hours,
            timers,
            send,
            state: Mutex::new(State { log, trades, review, ..Default::default() }),
        })
    }

    // ---- State for the window ---------------------------------------------

    fn saved_mandate(&self) -> Value {
        with_defaults(self.storage.get_value("daytraderMandate").as_ref())
    }

    fn price(&self, symbol: &str) -> Option<f64> {
        self.market.stocks().iter().find(|s| s["symbol"] == symbol).and_then(|s| s["price"].as_f64())
    }

    fn pnl_base(&self, s: &State) -> f64 {
        let stocks = self.market.stocks();
        s.books
            .iter()
            .map(|(symbol, b)| {
                let price = stocks.iter().find(|x| x["symbol"] == *symbol).and_then(|x| x["price"].as_f64());
                let unrealized = match price {
                    Some(p) if b.shares != 0 => b.shares as f64 * (p - b.avg_cost),
                    _ => 0.0,
                };
                self.market.to_base(b.realized + unrealized, b.currency.as_deref())
            })
            .sum()
    }

    fn trades_today(&self, s: &State) -> i64 {
        if s.trades.0.as_deref() == Some(local_day((self.now)()).as_str()) {
            s.trades.1
        } else {
            0
        }
    }

    fn state_json(&self, s: &State) -> Value {
        let stocks: Vec<Value> = s
            .books
            .iter()
            .map(|(symbol, b)| {
                let price = self.price(symbol);
                let unrealized = match price {
                    Some(p) if b.shares != 0 => round2(b.shares as f64 * (p - b.avg_cost)),
                    _ => 0.0,
                };
                json!({
                    "symbol": symbol, "currency": b.currency, "price": price, "shares": b.shares,
                    "avgCost": if b.shares != 0 { json!(round2(b.avg_cost)) } else { Value::Null },
                    "realized": round2(b.realized), "unrealized": unrealized, "pending": b.pending_id.is_some(),
                    "last": s.log.iter().find(|e| e["symbol"] == *symbol).cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        json!({
            "running": s.running,
            "mandate": s.mandate.as_ref().map(|m| serde_json::to_value(m).unwrap()).unwrap_or_else(|| self.saved_mandate()),
            "brain": s.brain.as_ref().map(|b| json!({ "id": b.id, "name": b.name })),
            "startedAt": s.started_at,
            "nextAt": if s.running { json!(s.next_at) } else { Value::Null },
            "stopReason": s.stop_reason,
            "tradesToday": self.trades_today(s),
            "baseCurrency": self.market.base_currency(),
            "pnlBase": round2(self.pnl_base(s)),
            "stocks": stocks,
            "log": s.log.iter().take(100).cloned().collect::<Vec<_>>(),
            "review": s.review,
        })
    }

    pub fn state(&self) -> Value {
        let s = self.state.lock().unwrap();
        self.state_json(&s)
    }

    fn changed(&self) {
        let state = self.state();
        (self.send)(DayTraderEvent::Change(state));
    }

    // ---- Start and stop ----------------------------------------------------

    pub async fn start(&self, input: &Value) -> Value {
        if self.state.lock().unwrap().running {
            return json!({ "ok": false, "error": "The DayTrader is already running." });
        }
        let allowed: Vec<String> = self.market.stocks().iter().filter_map(|s| s["symbol"].as_str().map(String::from)).collect();
        let mandate = match normalize_mandate(input, &allowed) {
            Ok(m) => m,
            Err(e) => return json!({ "ok": false, "error": e }),
        };
        let trading = self.market.trading();
        if trading["supported"] != true {
            return json!({ "ok": false, "error": "Connect to Interactive Brokers (or use the demo) first." });
        }
        if trading["limits"]["enabled"] != true {
            return json!({ "ok": false, "error": "Turn on order proposals in Settings first." });
        }
        if trading["account"]["paper"] != true {
            return json!({ "ok": false, "error": "The DayTrader only trades paper accounts." });
        }
        let brain = match (self.brain_for)(&mandate) {
            Ok(b) => b,
            Err(e) => return json!({ "ok": false, "error": e }),
        };
        self.storage.set_value("daytraderMandate", serde_json::to_value(&mandate).unwrap());

        // Seed each stock's bars from today's history; keep books that still hold shares from an earlier run.
        let mut seeded = Vec::new();
        for symbol in &mandate.symbols {
            let history = self.market.history(symbol, "1D").await;
            let bars: Vec<Bar> = if history["ok"] == true {
                history["bars"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|b| {
                        Some(Bar { time: b["t"].as_i64()?, open: b["o"].as_f64()?, high: b["h"].as_f64()?, low: b["l"].as_f64()?, close: b["c"].as_f64()?, volume: b["v"].as_f64().unwrap_or(0.0) })
                    })
                    .collect()
            } else {
                Vec::new()
            };
            seeded.push((symbol.clone(), bars));
        }
        let stocks = self.market.stocks();
        let now = (self.now)();
        {
            let mut s = self.state.lock().unwrap();
            if s.running {
                return json!({ "ok": false, "error": "The DayTrader is already running." });
            }
            for (symbol, bars) in seeded {
                let currency = stocks.iter().find(|x| x["symbol"] == symbol).and_then(|x| x["currency"].as_str().map(String::from));
                let mut builder = BarBuilder::new(5);
                builder.seed(bars);
                match s.book(&symbol) {
                    Some(book) => {
                        book.currency = currency.or(book.currency.take());
                        book.bars = builder;
                    }
                    None => s.books.push((symbol, Book { bars: builder, shares: 0, avg_cost: 0.0, realized: 0.0, currency, pending_id: None, pending_since: 0 })),
                }
            }
            s.mandate = Some(mandate.clone());
            s.brain = Some(brain.clone());
            s.stop_reason = None;
            s.failures = 0;
            s.started_at = Some(now);
            s.running = true;
            s.next_at = Some(now + mandate.interval_min * 60_000);
        }
        self.note(&format!("Started with {}: {}, every {} min.", brain.name, mandate.symbols.join(", "), mandate.interval_min));
        if self.timers {
            let me = self.me.clone();
            let every = Duration::from_secs(mandate.interval_min as u64 * 60);
            let timer = tokio::spawn(async move {
                loop {
                    tokio::time::sleep(every).await;
                    let Some(t) = me.upgrade() else { return };
                    t.run_cycle().await;
                }
            });
            self.state.lock().unwrap().timer = Some(timer);
        }
        if let Some(me) = self.me.upgrade() {
            tokio::spawn(async move { me.run_cycle().await });
        }
        json!({ "ok": true })
    }

    /// Stops deciding; with flatten, also cancels its orders and sells what it holds.
    pub async fn stop(&self, reason: &str, flatten: bool) -> Value {
        {
            let mut s = self.state.lock().unwrap();
            if !s.running && !flatten {
                return json!({ "ok": true });
            }
            s.running = false;
            if let Some(t) = s.timer.take() {
                t.abort();
            }
            s.stop_reason = Some(reason.to_string());
        }
        self.note(reason);
        if flatten {
            self.flatten_all("Closing the position as the DayTrader stops.").await;
        }
        let review = self.make_review();
        self.storage.set_value("daytraderReview", review.clone());
        self.state.lock().unwrap().review = review.clone();
        (self.send)(DayTraderEvent::Stopped { reason: reason.to_string(), review });
        self.changed();
        json!({ "ok": true })
    }

    // ---- The decision loop -------------------------------------------------

    /// One round of decisions; public so tests and the "Decide now" button can run it.
    pub async fn run_cycle(&self) {
        let symbols = {
            let mut s = self.state.lock().unwrap();
            let Some(m) = s.mandate.clone().filter(|_| s.running && !s.busy) else { return };
            s.busy = true;
            s.next_at = Some((self.now)() + m.interval_min * 60_000);
            m.symbols
        };
        for symbol in symbols {
            if !self.state.lock().unwrap().running {
                break;
            }
            self.decide(&symbol).await;
        }
        self.state.lock().unwrap().busy = false;
        self.changed();
    }

    fn session(&self, symbol: &str, flatten_minutes: i64) -> Session {
        if !self.market_hours {
            return Session { open: true, closing: false, minutes_to_close: None, day_start: 0 };
        }
        let market = market_of_symbol(symbol);
        let now = (self.now)();
        let hours = self.market.market_hours(&market);
        let closed = Session { open: false, closing: false, minutes_to_close: None, day_start: 0 };
        let (Some(open), Some(close)) = (open_time(&market, now), close_time(&market, now, hours.as_ref())) else { return closed };
        if now < open + 5 * 60_000 || now >= close {
            return closed;
        }
        let minutes = crate::util::js_round((close - now) as f64 / 60_000.0) as i64;
        Session { open: true, closing: minutes <= flatten_minutes, minutes_to_close: Some(minutes), day_start: open }
    }

    async fn decide(&self, symbol: &str) {
        let price = self.price(symbol);
        let (mandate, pending, brain) = {
            let mut s = self.state.lock().unwrap();
            let (Some(m), Some(brain)) = (s.mandate.clone(), s.brain.clone()) else { return };
            let Some(book) = s.book(symbol) else { return };
            (m, book.pending_id.clone().map(|id| (id, book.pending_since)), brain)
        };
        let session = self.session(symbol, mandate.flatten_minutes);
        if !session.open {
            let repeat = {
                let s = self.state.lock().unwrap();
                s.log.first().is_some_and(|e| e["symbol"] == symbol && e["outcome"] == "Market closed")
            };
            if !repeat {
                self.entry(Some(symbol), json!({ "kind": "info", "outcome": "Market closed" }));
            }
            return;
        }
        // An order that hasn't filled by the next round is stale.
        if let Some((id, since)) = pending {
            if (self.now)() - since >= mandate.interval_min * 60_000 - 5_000 {
                self.market.cancel(&id).await;
                self.entry(Some(symbol), json!({ "kind": "info", "outcome": "Cancelled an order that didn't fill" }));
            }
        }
        let (shares, pending_now) = {
            let mut s = self.state.lock().unwrap();
            let b = s.book(symbol).unwrap();
            (b.shares, b.pending_id.is_some())
        };
        if session.closing {
            if let (true, false, Some(p)) = (shares > 0, pending_now, price) {
                self.send_order(symbol, GateOrder { side: "sell".into(), quantity: shares, limit_price: round2(p * 0.998) }, "Market closes soon; closing the position.", None).await;
            }
            return;
        }

        let snapshot = self.snapshot(symbol, price, &session);
        let raw = brain.decide(&snapshot).await;
        let raw = match raw {
            Ok(r) => {
                self.state.lock().unwrap().failures = 0;
                r
            }
            Err(e) => {
                let failures = {
                    let mut s = self.state.lock().unwrap();
                    s.failures += 1;
                    s.failures
                };
                self.entry(Some(symbol), json!({ "kind": "error", "outcome": format!("Decision failed: {e}") }));
                if failures >= 3 {
                    self.stop(&format!("Paused: the decision maker failed three times in a row ({e}). Positions are kept."), false).await;
                }
                return;
            }
        };
        let decision = match parse_decision(&raw) {
            Ok(d) => d,
            Err(e) => {
                self.entry(Some(symbol), json!({ "kind": "error", "outcome": e }));
                return;
            }
        };
        let verdict = {
            let mut s = self.state.lock().unwrap();
            let trades_today = self.trades_today(&s);
            let b = s.book(symbol).unwrap();
            vet_decision(&decision, &GateCtx { price, position: b.shares, trades_today, pending: b.pending_id.is_some(), closing: session.closing, mandate: &mandate })
        };
        let mut fields = decision.to_json();
        match verdict {
            Verdict::Hold => {
                fields["kind"] = json!("hold");
                fields["outcome"] = json!("Hold");
                self.entry(Some(symbol), fields);
            }
            Verdict::Blocked(reason) => {
                fields["kind"] = json!("blocked");
                fields["outcome"] = json!(format!("Blocked: {reason}"));
                self.entry(Some(symbol), fields);
            }
            Verdict::Send { order, cut } => {
                self.send_order(symbol, order, &decision.reason, cut.then_some("cut")).await;
            }
        }
    }

    fn snapshot(&self, symbol: &str, price: Option<f64>, session: &Session) -> Value {
        let s = self.state.lock().unwrap();
        let m = s.mandate.as_ref().unwrap();
        let (_, book) = s.books.iter().find(|(x, _)| x == symbol).unwrap();
        let bars = &book.bars.bars;
        let p = price.unwrap_or(0.0);
        let recent: Vec<Value> = s
            .log
            .iter()
            .filter(|e| e["symbol"] == symbol && e["kind"] != "info")
            .take(5)
            .map(|e| json!({ "time": e["at"].as_i64().map(hhmm_utc), "action": e["action"], "quantity": e["quantity"], "limitPrice": e["limitPrice"], "outcome": e["outcome"] }))
            .collect();
        json!({
            "version": 1,
            "time": iso((self.now)()),
            "symbol": symbol,
            "currency": book.currency,
            "price": price.map(|v| round_to(v, 4)),
            "position": {
                "shares": book.shares,
                "avgCost": if book.shares != 0 { json!(round2(book.avg_cost)) } else { Value::Null },
                "unrealized": if book.shares != 0 { round2(book.shares as f64 * (p - book.avg_cost)) } else { 0.0 },
                "realized": round2(book.realized),
            },
            "dayPnl": { "value": round2(self.pnl_base(&s)), "currency": self.market.base_currency(), "lossStop": m.daily_loss_stop },
            "limits": {
                "maxPositionValue": m.max_position_value,
                "tradesLeft": (m.max_trades_per_day - self.trades_today(&s)).max(0),
                "minutesToClose": session.minutes_to_close,
                "intervalMin": m.interval_min,
            },
            "indicators": indicators(bars, session.day_start),
            "bars": bars[bars.len().saturating_sub(24)..].iter().map(|b| json!([hhmm_utc(b.time), round_to(b.open, 4), round_to(b.high, 4), round_to(b.low, 4), round_to(b.close, 4), b.volume])).collect::<Vec<_>>(),
            "barFormat": ["time UTC", "open", "high", "low", "close", "volume"],
            "recentDecisions": recent,
        })
    }

    async fn send_order(&self, symbol: &str, order: GateOrder, reason: &str, note: Option<&str>) -> bool {
        let brain_name = self.state.lock().unwrap().brain.as_ref().map(|b| b.name.clone()).unwrap_or_else(|| "stop".into());
        let input = json!({ "symbol": symbol, "side": order.side, "quantity": order.quantity, "limitPrice": order.limit_price, "tif": "DAY", "reason": reason });
        let order_fields = |kind: &str, outcome: String| json!({ "kind": kind, "action": order.side, "quantity": order.quantity, "limitPrice": order.limit_price, "reason": reason, "outcome": outcome });
        let proposed = self.market.propose(&format!("DayTrader · {brain_name}"), &input).await;
        if proposed["ok"] != true {
            let problems: Vec<String> = match proposed["problems"].as_array() {
                Some(p) => p.iter().map(crate::util::to_text).collect(),
                None => vec![crate::util::to_text(&proposed["error"])],
            };
            self.entry(Some(symbol), order_fields("blocked", format!("Blocked by the order checks: {}", problems.join("; "))));
            return false;
        }
        let id = proposed["proposal"]["id"].as_str().unwrap_or("").to_string();
        self.state.lock().unwrap().orders.insert(id.clone(), Tracked { symbol: symbol.into(), side: order.side.clone(), seen: 0.0 });
        let sent = self.market.confirm(&id).await;
        if sent["ok"] != true {
            self.state.lock().unwrap().orders.remove(&id);
            let mut parts = vec![crate::util::to_text(&sent["error"])];
            parts.extend(sent["problems"].as_array().into_iter().flatten().map(crate::util::to_text));
            self.entry(Some(symbol), order_fields("error", format!("Not sent: {}", parts.join(" "))));
            return false;
        }
        let now = (self.now)();
        {
            let mut s = self.state.lock().unwrap();
            if let Some(b) = s.book(symbol) {
                b.pending_id = Some(id.clone());
                b.pending_since = now;
            }
            let day = local_day(now);
            let count = if s.trades.0.as_deref() == Some(day.as_str()) { s.trades.1 } else { 0 } + 1;
            s.trades = (Some(day.clone()), count);
            self.storage.set_value("daytraderTrades", json!({ "day": day, "count": count }));
        }
        let mut fields = order_fields(
            "sent",
            format!("Sent: {} {} at {}{}", order.side, order.quantity, crate::util::js_num(order.limit_price), if note == Some("cut") { " (cut to the position limit)" } else { "" }),
        );
        fields["id"] = json!(id);
        self.entry(Some(symbol), fields);
        true
    }

    async fn flatten_all(&self, reason: &str) {
        let books: Vec<(String, Option<String>, i64)> = self.state.lock().unwrap().books.iter().map(|(s, b)| (s.clone(), b.pending_id.clone(), b.shares)).collect();
        for (symbol, pending, shares) in books {
            if let Some(id) = pending {
                self.market.cancel(&id).await;
            }
            if let Some(b) = self.state.lock().unwrap().book(&symbol) {
                b.pending_id = None;
            }
            if let (true, Some(price)) = (shares > 0, self.price(&symbol)) {
                self.send_order(&symbol, GateOrder { side: "sell".into(), quantity: shares, limit_price: round2(price * 0.995) }, reason, Some("flatten")).await;
            }
        }
    }

    // ---- Prices, fills and P&L --------------------------------------------

    /// New prices from the manager: extend the bars and watch the daily loss stop.
    pub fn on_prices(&self, stocks: &[Value]) {
        let now = (self.now)();
        let stop = {
            let mut s = self.state.lock().unwrap();
            for st in stocks {
                if let (Some(symbol), Some(price)) = (st["symbol"].as_str(), st["price"].as_f64()) {
                    if let Some(b) = s.book(symbol) {
                        b.bars.tick(now, price, 0.0);
                    }
                }
            }
            let pnl = self.pnl_base(&s);
            let limit = s.mandate.as_ref().map(|m| m.daily_loss_stop).unwrap_or(f64::MAX);
            if s.running && pnl <= -limit && !s.stopping {
                s.stopping = true;
                Some(pnl)
            } else {
                None
            }
        };
        if let (Some(pnl), Some(me)) = (stop, self.me.upgrade()) {
            let reason = format!("Daily loss stop reached ({} {}). Closing all positions.", crate::util::js_num(round2(pnl)), self.market.base_currency().unwrap_or_default());
            tokio::spawn(async move {
                me.stop(&reason, true).await;
                me.state.lock().unwrap().stopping = false;
            });
        }
    }

    /// A proposal changed: count the DayTrader's own fills.
    pub fn on_proposal(&self, p: &Value) {
        let id = p["id"].as_str().unwrap_or("");
        let entry = {
            let mut s = self.state.lock().unwrap();
            let Some(mine) = s.orders.get(id) else { return };
            let (symbol, side, seen) = (mine.symbol.clone(), mine.side.clone(), mine.seen);
            let filled = p["filled"].as_f64().unwrap_or(0.0);
            let avg = p["avgPrice"].as_f64().unwrap_or(0.0);
            let delta = filled - seen;
            let mut entry = None;
            if delta > 0.0 && avg > 0.0 {
                s.orders.get_mut(id).unwrap().seen = filled;
                let book = s.book(&symbol).unwrap();
                let delta_i = delta as i64;
                if side == "buy" {
                    book.avg_cost = (book.shares as f64 * book.avg_cost + delta * avg) / (book.shares as f64 + delta);
                    book.shares += delta_i;
                } else {
                    let qty = delta_i.min(book.shares);
                    book.realized += qty as f64 * (avg - book.avg_cost);
                    book.shares -= qty;
                    if book.shares == 0 {
                        book.avg_cost = 0.0;
                    }
                }
                let at = round_to(avg, 4);
                entry = Some((symbol.clone(), json!({ "kind": "fill", "action": side, "quantity": delta_i, "limitPrice": at, "outcome": format!("Filled: {side} {delta_i} at {}", crate::util::js_num(at)) })));
            }
            if p["status"].as_str().is_some_and(|st| FINAL.contains(&st)) {
                s.orders.remove(id);
                if let Some(b) = s.book(&symbol) {
                    if b.pending_id.as_deref() == Some(id) {
                        b.pending_id = None;
                    }
                }
            }
            entry
        };
        if let Some((symbol, fields)) = entry {
            self.entry(Some(&symbol), fields);
        }
        self.changed();
    }

    fn make_review(&self) -> Value {
        let s = self.state.lock().unwrap();
        let since = s.started_at.unwrap_or(0);
        let entries: Vec<&Value> = s.log.iter().filter(|e| e["at"].as_i64().unwrap_or(0) >= since).collect();
        let count = |kinds: &[&str]| entries.iter().filter(|e| kinds.iter().any(|k| e["kind"] == *k)).count();
        json!({
            "at": (self.now)(),
            "reason": s.stop_reason,
            "brain": s.brain.as_ref().map(|b| b.name.clone()),
            "orders": count(&["sent"]),
            "fills": count(&["fill"]),
            "decisions": count(&["sent", "hold", "blocked"]),
            "blocked": count(&["blocked"]),
            "pnlBase": round2(self.pnl_base(&s)),
            "baseCurrency": self.market.base_currency(),
            "stocks": s.books.iter().map(|(symbol, b)| json!({ "symbol": symbol, "realized": round2(b.realized), "shares": b.shares })).collect::<Vec<_>>(),
        })
    }

    // ---- Log ---------------------------------------------------------------

    fn entry(&self, symbol: Option<&str>, fields: Value) {
        {
            let mut s = self.state.lock().unwrap();
            let mut entry = Map::new();
            entry.insert("at".into(), json!((self.now)()));
            entry.insert("symbol".into(), json!(symbol));
            entry.insert("brain".into(), json!(s.brain.as_ref().map(|b| b.name.clone())));
            for k in ["action", "quantity", "limitPrice"] {
                entry.insert(k.into(), Value::Null);
            }
            entry.insert("reason".into(), json!(""));
            if let Some(f) = fields.as_object() {
                for (k, v) in f {
                    entry.insert(k.clone(), v.clone());
                }
            }
            s.log.insert(0, Value::Object(entry));
            s.log.truncate(LOG_KEEP);
            self.storage.set_value("daytraderLog", Value::Array(s.log.clone()));
        }
        self.changed();
    }

    fn note(&self, text: &str) {
        self.entry(None, json!({ "kind": "info", "outcome": text }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daytrader::brains::Decide;
    use std::sync::atomic::{AtomicI64, Ordering};

    /// A stand-in for the manager: prices, history, and a book that fills at the limit.
    #[derive(Default)]
    struct Fake {
        stocks: Mutex<Vec<Value>>,
        trading: Mutex<Value>,
        sent: Mutex<Vec<String>>,
        cancelled: Mutex<Vec<String>>,
        n: Mutex<u32>,
    }

    #[async_trait]
    impl Market for Fake {
        fn stocks(&self) -> Vec<Value> {
            self.stocks.lock().unwrap().clone()
        }
        fn trading(&self) -> Value {
            self.trading.lock().unwrap().clone()
        }
        async fn history(&self, _: &str, _: &str) -> Value {
            json!({ "ok": true, "bars": [] })
        }
        fn base_currency(&self) -> Option<String> {
            Some("USD".into())
        }
        fn to_base(&self, value: f64, _: Option<&str>) -> f64 {
            value
        }
        async fn propose(&self, _: &str, input: &Value) -> Value {
            let mut n = self.n.lock().unwrap();
            *n += 1;
            json!({ "ok": true, "proposal": { "id": format!("p{n}"), "symbol": input["symbol"] } })
        }
        async fn confirm(&self, id: &str) -> Value {
            self.sent.lock().unwrap().push(id.into());
            json!({ "ok": true })
        }
        async fn cancel(&self, id: &str) {
            self.cancelled.lock().unwrap().push(id.into());
        }
        fn market_hours(&self, _: &str) -> Option<Hours> {
            None
        }
    }

    fn fake(price: f64) -> Arc<Fake> {
        let f = Fake::default();
        *f.stocks.lock().unwrap() = vec![json!({ "symbol": "AAPL", "price": price, "currency": "USD" })];
        *f.trading.lock().unwrap() = json!({ "supported": true, "limits": { "enabled": true }, "account": { "id": "DU1", "paper": true } });
        Arc::new(f)
    }

    fn set_price(f: &Fake, t: &DayTrader, price: f64) {
        f.stocks.lock().unwrap()[0]["price"] = json!(price);
        t.on_prices(&f.stocks());
    }

    struct Script(Mutex<Vec<Result<Value, String>>>, Mutex<Vec<Value>>);

    #[async_trait]
    impl Decide for Script {
        async fn decide(&self, snapshot: &Value) -> Result<Value, String> {
            self.1.lock().unwrap().push(snapshot.clone());
            let mut answers = self.0.lock().unwrap();
            if answers.len() > 1 {
                answers.remove(0)
            } else {
                answers[0].clone()
            }
        }
    }

    fn trader(market: Arc<Fake>, answers: Vec<Result<Value, String>>) -> (Arc<DayTrader>, Arc<Script>, Arc<AtomicI64>) {
        let script = Arc::new(Script(Mutex::new(answers), Mutex::new(Vec::new())));
        let s2 = script.clone();
        let now = Arc::new(AtomicI64::new(1_797_872_400_000)); // 2026-12-21 17:00 UTC
        let n2 = now.clone();
        let t = DayTrader::build(
            market,
            Arc::new(Storage::memory(json!({}))),
            Box::new(move |_| Ok(Brain { id: "test".into(), name: "Test".into(), decider: s2.clone() })),
            false,
            Arc::new(|_| {}),
            Box::new(move || n2.load(Ordering::SeqCst)),
            false,
        );
        (t, script, now)
    }

    fn fill(t: &DayTrader, id: &str, filled: f64, avg: f64) {
        t.on_proposal(&json!({ "id": id, "filled": filled, "avgPrice": avg, "status": "filled" }));
    }

    async fn settle() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    #[tokio::test]
    async fn sends_what_passes_tracks_fills_and_pnl_holds_are_logged() {
        let m = fake(100.0);
        let (t, script, now) = trader(
            m.clone(),
            vec![
                Ok(json!({ "action": "buy", "quantity": 5, "limitPrice": 100, "reason": "setup" })),
                Ok(json!({ "action": "hold", "reason": "wait" })),
                Ok(json!({ "action": "sell", "quantity": 5, "limitPrice": 104, "reason": "target" })),
            ],
        );
        assert_eq!(t.start(&json!({ "symbols": ["AAPL"], "maxPositionValue": 1000, "dailyLossStop": 100 })).await["ok"], true);
        settle().await;
        assert_eq!(*m.sent.lock().unwrap(), ["p1"]);
        fill(&t, "p1", 5.0, 100.0);
        assert_eq!(t.state()["stocks"][0]["shares"], 5);

        now.fetch_add(60_000, Ordering::SeqCst);
        t.run_cycle().await;
        assert_eq!(t.state()["log"][0]["kind"], "hold");
        assert_eq!(script.1.lock().unwrap()[1]["position"]["shares"], 5);

        set_price(&m, &t, 104.0);
        now.fetch_add(60_000, Ordering::SeqCst);
        t.run_cycle().await;
        assert_eq!(*m.sent.lock().unwrap(), ["p1", "p2"]);
        fill(&t, "p2", 5.0, 104.0);
        let s = t.state();
        assert_eq!((s["stocks"][0]["shares"].as_i64(), s["stocks"][0]["realized"].as_f64(), s["pnlBase"].as_f64(), s["tradesToday"].as_i64()), (Some(0), Some(20.0), Some(20.0), Some(2)));
        let first = &script.1.lock().unwrap()[0];
        assert_eq!(first["version"], 1);
        assert!(first.get("indicators").is_some() && first.get("limits").is_some());
    }

    #[tokio::test]
    async fn the_daily_loss_stop_closes_everything() {
        let m = fake(100.0);
        let (t, _, _) = trader(m.clone(), vec![Ok(json!({ "action": "buy", "quantity": 10, "limitPrice": 100, "reason": "go" }))]);
        t.start(&json!({ "symbols": ["AAPL"], "maxPositionValue": 1000, "dailyLossStop": 50 })).await;
        settle().await;
        fill(&t, "p1", 10.0, 100.0);
        set_price(&m, &t, 94.0); // -60
        settle().await;
        let s = t.state();
        assert_eq!(s["running"], false);
        assert!(s["stopReason"].as_str().unwrap().contains("Daily loss stop"));
        assert_eq!(*m.sent.lock().unwrap(), ["p1", "p2"], "a closing sell went out");
        assert_eq!(s["review"]["orders"], 2);
    }

    #[tokio::test]
    async fn a_failing_brain_pauses_without_selling_and_live_accounts_are_refused() {
        let m = fake(100.0);
        let (t, _, now) = trader(m.clone(), vec![Err("boom".into())]);
        t.start(&json!({ "symbols": ["AAPL"] })).await;
        settle().await;
        for _ in 0..3 {
            now.fetch_add(60_000, Ordering::SeqCst);
            t.run_cycle().await;
        }
        assert_eq!(t.state()["running"], false);
        assert!(t.state()["stopReason"].as_str().unwrap().contains("failed three times"));
        assert!(m.sent.lock().unwrap().is_empty());

        let live = fake(100.0);
        *live.trading.lock().unwrap() = json!({ "supported": true, "limits": { "enabled": true }, "account": { "id": "U123", "paper": false } });
        let (t, _, _) = trader(live, vec![Ok(json!({ "action": "hold" }))]);
        assert!(t.start(&json!({ "symbols": ["AAPL"] })).await["error"].as_str().unwrap().contains("only trades paper"));
    }
}
