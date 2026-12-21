//! Price feeds: the demo and Interactive Brokers. A feed runs its own tasks
//! and reports through a channel of `FeedEvent`s; the manager asks it for
//! history, searches, scans, option chains and orders.
//!
//! Prices are buffered per symbol and flushed on an interval, so a busy
//! ticker never starves a quiet one and the window isn't redrawn on every tick.

pub mod demo;
pub mod ibkr;

use crate::activity::Activity;
use crate::history::Bar;
use crate::options::Chain;
use crate::portfolio::{Account, RawPosition};
use crate::scanner::ScanRow;
use crate::stock::Trade;
use crate::trading::proposals::OrderRequest;
use async_trait::async_trait;
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;
use tokio::task::JoinHandle;

const MAX_RECONNECT_DELAY_MS: u64 = 60_000;

#[derive(Debug, Clone, PartialEq)]
pub enum FeedEvent {
    /// Connection state, see STATUS in renderer/renderer.js.
    Status(String),
    Trades(Vec<Trade>),
    SymbolError { symbol: String, message: String },
    /// The previous session's closing price.
    Reference { symbol: String, prev_close: f64 },
    /// symbol -> { bid, ask, dayHigh, dayLow, dayOpen, high52, low52, dividends, hours, company }
    Details(Map<String, Value>),
    Account(Vec<Account>),
    Portfolio(Vec<RawPosition>),
    Activity(Activity),
    /// For orders this app sent.
    OrderStatus { order_id: i64, status: String, filled: f64, avg_price: f64 },
    OrderError { order_id: i64, message: String },
}

/// A search hit, in the app's symbol format.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SearchResult {
    pub symbol: String,
    pub ticker: String,
    pub name: String,
    pub market: String,
    pub currency: String,
}

/// What a feed can do besides prices.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Caps {
    pub portfolio: bool,
    pub history: bool,
    pub scanner: bool,
    pub options: bool,
    pub orders: bool,
    pub activity: bool,
}

#[async_trait]
pub trait Feed: Send + Sync {
    fn caps(&self) -> Caps;
    /// Starts connecting; events follow on the channel.
    fn connect(&self);
    fn subscribe(&self, symbol: &str);
    fn unsubscribe(&self, symbol: &str);
    /// Stops every task; no events after this.
    fn close(&self);
    async fn search_symbols(&self, query: &str) -> Result<Vec<SearchResult>, String>;
    async fn get_history(&self, symbol: &str, range: &str) -> Result<Vec<Bar>, String>;
    async fn scan(&self, kind: &str, market: &str) -> Result<Vec<ScanRow>, String>;
    /// The chain for one expiry (the nearest when None); `known_price` saves a snapshot.
    async fn get_option_chain(&self, symbol: &str, expiry: Option<String>, known_price: Option<f64>) -> Result<Chain, String>;
    /// Only the proposal book calls this, after the user clicked Send.
    async fn submit_order(&self, order: OrderRequest) -> Result<i64, String>;
    async fn cancel_order(&self, order_id: i64) -> Result<(), String>;
}

struct CoreState {
    symbols: Vec<String>,
    pending: HashMap<String, Trade>,
    status: Option<String>,
    reconnect_delay: u64,
    tasks: Vec<JoinHandle<()>>,
    closed: bool,
}

/// What every feed shares: the subscribed symbols, the price buffer, the
/// status, reconnect backoff and the feed's tasks.
pub struct Core {
    tx: UnboundedSender<FeedEvent>,
    state: Mutex<CoreState>,
}

impl Core {
    pub fn new(tx: UnboundedSender<FeedEvent>, symbols: &[String]) -> Self {
        let mut unique: Vec<String> = Vec::new();
        for s in symbols {
            if !unique.contains(s) {
                unique.push(s.clone());
            }
        }
        Core {
            tx,
            state: Mutex::new(CoreState { symbols: unique, pending: HashMap::new(), status: None, reconnect_delay: 1000, tasks: Vec::new(), closed: false }),
        }
    }

    pub fn emit(&self, event: FeedEvent) {
        if !self.state.lock().unwrap().closed {
            let _ = self.tx.send(event);
        }
    }

    pub fn symbols(&self) -> Vec<String> {
        self.state.lock().unwrap().symbols.clone()
    }

    pub fn has(&self, symbol: &str) -> bool {
        self.state.lock().unwrap().symbols.iter().any(|s| s == symbol)
    }

    /// True when the symbol is new.
    pub fn add(&self, symbol: &str) -> bool {
        let mut s = self.state.lock().unwrap();
        if s.symbols.iter().any(|x| x == symbol) {
            return false;
        }
        s.symbols.push(symbol.to_string());
        true
    }

    /// True when the symbol was there.
    pub fn remove(&self, symbol: &str) -> bool {
        let mut s = self.state.lock().unwrap();
        let before = s.symbols.len();
        s.symbols.retain(|x| x != symbol);
        s.pending.remove(symbol);
        s.symbols.len() != before
    }

    /// Records a price; the newest one per symbol wins.
    pub fn push(&self, trade: Trade) {
        let mut s = self.state.lock().unwrap();
        if !s.symbols.iter().any(|x| *x == trade.symbol) {
            return;
        }
        if s.pending.get(&trade.symbol).is_none_or(|p| trade.time >= p.time) {
            s.pending.insert(trade.symbol.clone(), trade);
        }
    }

    /// Sends the buffered prices, oldest symbol first.
    pub fn flush_trades(&self) {
        let trades: Vec<Trade> = {
            let mut s = self.state.lock().unwrap();
            if s.pending.is_empty() {
                return;
            }
            let order = s.symbols.clone();
            let mut pending = std::mem::take(&mut s.pending);
            order.iter().filter_map(|sym| pending.remove(sym)).collect()
        };
        self.emit(FeedEvent::Trades(trades));
    }

    pub fn reference(&self, symbol: &str, prev_close: f64) {
        if self.has(symbol) && prev_close.is_finite() && prev_close > 0.0 {
            self.emit(FeedEvent::Reference { symbol: symbol.to_string(), prev_close });
        }
    }

    pub fn status(&self) -> Option<String> {
        self.state.lock().unwrap().status.clone()
    }

    pub fn set_status(&self, state: &str) {
        {
            let mut s = self.state.lock().unwrap();
            if s.status.as_deref() == Some(state) {
                return;
            }
            s.status = Some(state.to_string());
        }
        self.emit(FeedEvent::Status(state.to_string()));
    }

    /// The delay before the next reconnect; doubles up to a minute.
    pub fn next_reconnect_delay(&self) -> Duration {
        let mut s = self.state.lock().unwrap();
        let d = s.reconnect_delay;
        s.reconnect_delay = (d * 2).min(MAX_RECONNECT_DELAY_MS);
        Duration::from_millis(d)
    }

    pub fn reset_backoff(&self) {
        self.state.lock().unwrap().reconnect_delay = 1000;
    }

    /// Keeps a task so `close` stops it.
    pub fn keep(&self, task: JoinHandle<()>) {
        let mut s = self.state.lock().unwrap();
        if s.closed {
            task.abort();
        } else {
            s.tasks.retain(|t| !t.is_finished());
            s.tasks.push(task);
        }
    }

    pub fn is_closed(&self) -> bool {
        self.state.lock().unwrap().closed
    }

    /// Stops all tasks and the buffer; later events are dropped.
    pub fn close(&self) {
        let mut s = self.state.lock().unwrap();
        s.closed = true;
        s.pending.clear();
        for t in s.tasks.drain(..) {
            t.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stock::trade;

    #[tokio::test]
    async fn buffers_the_newest_price_per_symbol() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let core = Core::new(tx, &["AAPL".into(), "MSFT".into()]);
        let mut old = trade("AAPL", 1.0);
        old.time -= 10;
        core.push(trade("AAPL", 2.0));
        core.push(old);
        core.push(trade("XXX", 3.0));
        core.flush_trades();
        core.flush_trades();
        match rx.try_recv().unwrap() {
            FeedEvent::Trades(t) => assert_eq!(t.iter().map(|x| x.price).collect::<Vec<_>>(), vec![2.0]),
            other => panic!("{other:?}"),
        }
        assert!(rx.try_recv().is_err(), "an empty buffer sends nothing");
        core.set_status("live");
        core.set_status("live");
        assert_eq!(rx.try_recv().unwrap(), FeedEvent::Status("live".into()));
        assert!(rx.try_recv().is_err());
        assert_eq!(core.next_reconnect_delay(), Duration::from_millis(1000));
        assert_eq!(core.next_reconnect_delay(), Duration::from_millis(2000));
        core.close();
        core.set_status("offline");
        assert!(rx.try_recv().is_err(), "closed feeds are silent");
    }
}
