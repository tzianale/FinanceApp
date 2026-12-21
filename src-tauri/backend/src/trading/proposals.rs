//! Order proposals and their life: proposed → sending → working → filled,
//! or declined, expired, cancelled, failed. A proposal comes from a source
//! (Claude, the Options Scout, the DayTrader) through `propose`, and only
//! `confirm`, called when the user clicks Send (or by the DayTrader under
//! its mandate), ever reaches the broker.
//!
//! Every step is kept with its time, so the list doubles as an audit log.

use super::guard::{check_any, parse_any, Check, CheckResult, Ctx, Leg, Order};
use crate::storage::Storage;
use crate::util::local_day;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

/// Prices move; an old proposal must be made again.
const EXPIRE_MS: i64 = 15 * 60_000;
/// Proposals kept on disk.
const KEEP: usize = 300;

pub fn is_open(status: &str) -> bool {
    matches!(status, "proposed" | "sending" | "working")
}

fn is_sent(status: &str) -> bool {
    matches!(status, "sending" | "working" | "filled" | "partly filled")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Source {
    pub kind: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Step {
    pub at: i64,
    pub status: String,
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub id: String,
    pub source: Source,
    #[serde(flatten)]
    pub order: Order,
    pub currency: Option<String>,
    pub value: f64,
    pub value_base: Option<f64>,
    pub base_currency: Option<String>,
    #[serde(default)]
    pub multiplier: Option<f64>,
    #[serde(default)]
    pub max_loss: Option<f64>,
    #[serde(default)]
    pub checks: Vec<Check>,
    pub status: String,
    pub created_at: i64,
    #[serde(default)]
    pub history: Vec<Step>,
    #[serde(default)]
    pub order_id: Option<i64>,
    #[serde(default)]
    pub filled: f64,
    #[serde(default)]
    pub avg_price: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
}

/// What a broker needs to send one order.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderRequest {
    pub kind: String,
    pub symbol: String,
    pub side: String,
    pub quantity: f64,
    pub limit_price: f64,
    pub tif: String,
    pub legs: Option<Vec<Leg>>,
    pub multiplier: Option<f64>,
    pub account: String,
    #[serde(rename = "ref")]
    pub order_ref: String,
}

/// Status from the broker for an order this app sent.
#[derive(Debug, Clone, PartialEq)]
pub struct OrderStatus {
    pub order_id: i64,
    pub status: String,
    pub filled: Option<f64>,
    pub avg_price: Option<f64>,
}

/// What the book needs from the app: the checks' context, the broker, and
/// where to report changes.
#[async_trait]
pub trait BookHost: Send + Sync {
    /// The context for the checks, without `sent_today` and `now`.
    async fn context(&self, order: &Order) -> Ctx;
    /// Whether a broker that takes orders is connected.
    fn can_trade(&self) -> bool;
    async fn submit_order(&self, request: OrderRequest) -> Result<i64, String>;
    async fn cancel_order(&self, order_id: i64) -> Result<(), String>;
    /// After every change: what happened and to which proposal.
    fn changed(&self, what: &str, proposal: Option<&Proposal>);
}

/// The result of a book action, as the pages get it.
pub fn failure(error: &str, problems: Option<Vec<String>>) -> Value {
    match problems {
        Some(p) => json!({ "ok": false, "error": error, "problems": p }),
        None => json!({ "ok": false, "error": error }),
    }
}

pub struct ProposalBook {
    storage: Arc<Storage>,
    list: Mutex<Vec<Proposal>>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
}

impl ProposalBook {
    /// `simulated`: the demo's broker forgets its orders when the app quits; IBKR doesn't.
    pub fn new(storage: Arc<Storage>, simulated: bool, now: Box<dyn Fn() -> i64 + Send + Sync>) -> Self {
        let mut list: Vec<Proposal> = storage
            .get_value("proposals")
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| serde_json::from_value(p).ok())
            .collect();
        let t = now();
        // Anything mid-send when the app quit is unknown now; TWS has the truth.
        for p in &mut list {
            match p.status.as_str() {
                "proposed" => set(p, "expired", Some("The app was closed"), t),
                "sending" => set(p, "failed", Some("The app was closed while sending; check TWS"), t),
                "working" if simulated => set(p, "cancelled", Some("Demo orders end when the app closes"), t),
                _ => {}
            }
        }
        ProposalBook { storage, list: Mutex::new(list), now }
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    /// The newest 60, newest first.
    pub fn all(&self, host: &dyn BookHost) -> Vec<Proposal> {
        self.expire(host);
        let list = self.list.lock().unwrap();
        list.iter().rev().take(60).cloned().collect()
    }

    pub fn get(&self, id: &str) -> Option<Proposal> {
        self.list.lock().unwrap().iter().find(|p| p.id == id).cloned()
    }

    /// Value of orders sent today, in the base currency.
    pub fn sent_today(&self) -> f64 {
        let today = local_day(self.now());
        self.list
            .lock()
            .unwrap()
            .iter()
            .filter(|p| is_sent(&p.status) && p.sent_at.is_some_and(|t| local_day(t) == today))
            .map(|p| p.value_base.unwrap_or(0.0))
            .sum()
    }

    async fn ctx(&self, host: &dyn BookHost, order: &Order) -> Ctx {
        let mut ctx = host.context(order).await;
        ctx.sent_today = self.sent_today();
        ctx.now = self.now();
        ctx
    }

    /// Saves the list and tells the host; never called with the list locked.
    fn save(&self, host: &dyn BookHost, what: &str, id: Option<&str>) {
        let snapshot = {
            let mut list = self.list.lock().unwrap();
            let skip = list.len().saturating_sub(KEEP);
            list.drain(..skip);
            self.storage.set_value("proposals", serde_json::to_value(&*list).unwrap_or(Value::Array(vec![])));
            id.and_then(|id| list.iter().find(|p| p.id == id).cloned())
        };
        host.changed(what, snapshot.as_ref());
    }

    fn with<R>(&self, id: &str, f: impl FnOnce(&mut Proposal) -> R) -> Option<R> {
        let mut list = self.list.lock().unwrap();
        list.iter_mut().find(|p| p.id == id).map(f)
    }

    /// A source proposes an order. It is checked at once; one that fails
    /// isn't kept, and the source is told why.
    pub async fn propose(&self, host: &dyn BookHost, source: Source, input: &Value) -> Result<Proposal, Value> {
        let order = parse_any(input).map_err(|e| failure(&e, None))?;
        let result: CheckResult = check_any(&order, &self.ctx(host, &order).await);
        if !result.ok {
            return Err(failure("The order doesn't pass the checks.", Some(result.problems())));
        }
        let now = self.now();
        let name: String = source.name.chars().take(60).collect();
        let proposal = Proposal {
            id: uuid::Uuid::new_v4().to_string(),
            source: Source { kind: source.kind, name: name.clone() },
            order,
            currency: result.currency,
            value: result.value,
            value_base: result.value_base,
            base_currency: result.base_currency,
            multiplier: result.multiplier,
            max_loss: result.max_loss,
            checks: result.checks,
            status: "proposed".into(),
            created_at: now,
            history: vec![Step { at: now, status: "proposed".into(), note: Some(format!("Proposed by {name}")) }],
            order_id: None,
            filled: 0.0,
            avg_price: None,
            sent_at: None,
        };
        let id = proposal.id.clone();
        self.list.lock().unwrap().push(proposal);
        self.save(host, "proposed", Some(&id));
        Ok(self.get(&id).unwrap())
    }

    /// The user clicked Send. Checks run again with fresh prices and limits.
    pub async fn confirm(&self, host: &dyn BookHost, id: &str) -> Result<Proposal, Value> {
        self.expire(host);
        let p = self.get(id).ok_or_else(|| failure("That proposal no longer exists.", None))?;
        if p.status != "proposed" {
            return Err(failure(&format!("This order is already {}.", p.status), None));
        }
        let ctx = self.ctx(host, &p.order).await;
        let result = check_any(&p.order, &ctx);
        if !result.ok {
            self.with(id, |x| x.checks = result.checks.clone());
            self.save(host, "checked", Some(id));
            return Err(failure("The order no longer passes the checks.", Some(result.problems())));
        }
        if !host.can_trade() {
            return Err(failure("Not connected to a broker that can take orders.", None));
        }
        let now = self.now();
        // Check and claim in one step, so a double click can't send it twice.
        let claimed = self
            .with(id, |x| {
                if x.status != "proposed" {
                    return Err(x.status.clone());
                }
                x.checks = result.checks.clone();
                x.value_base = result.value_base;
                x.sent_at = Some(now);
                set(x, "sending", Some("Confirmed by you"), now);
                Ok(x.clone())
            })
            .ok_or_else(|| failure("That proposal no longer exists.", None))?
            .map_err(|status| failure(&format!("This order is already {status}."), None))?;
        self.save(host, "sending", Some(id));
        let request = OrderRequest {
            kind: claimed.order.kind.clone().unwrap_or_else(|| "stock".into()),
            symbol: claimed.order.symbol.clone(),
            side: claimed.order.side.clone(),
            quantity: claimed.order.quantity,
            limit_price: claimed.order.limit_price,
            tif: claimed.order.tif.clone(),
            legs: claimed.order.legs.clone(),
            multiplier: claimed.multiplier,
            account: ctx.account.as_ref().map(|a| a.id.clone()).unwrap_or_default(),
            order_ref: format!("firn:{}", &claimed.id[..8]),
        };
        match host.submit_order(request).await {
            Ok(order_id) => {
                self.with(id, |x| x.order_id = Some(order_id));
                self.save(host, "sent", Some(id));
                Ok(self.get(id).unwrap())
            }
            Err(e) => {
                let t = self.now();
                self.with(id, |x| set(x, "failed", Some(&e), t));
                self.save(host, "failed", Some(id));
                Err(failure(&e, None))
            }
        }
    }

    pub fn decline(&self, host: &dyn BookHost, id: &str) -> Result<(), Value> {
        let t = self.now();
        let ok = self.with(id, |p| {
            if p.status != "proposed" {
                return false;
            }
            set(p, "declined", Some("Declined by you"), t);
            true
        });
        if ok != Some(true) {
            return Err(failure("Only a proposal that wasn't sent can be declined.", None));
        }
        self.save(host, "declined", Some(id));
        Ok(())
    }

    /// Cancels a sent order that is still working.
    pub async fn cancel(&self, host: &dyn BookHost, id: &str) -> Result<(), Value> {
        let p = self.get(id).filter(|p| matches!(p.status.as_str(), "sending" | "working") && p.order_id.is_some());
        let Some(p) = p else { return Err(failure("Only a working order can be cancelled.", None)) };
        if !host.can_trade() {
            return Err(failure("Not connected to the broker.", None));
        }
        host.cancel_order(p.order_id.unwrap()).await.map_err(|e| failure(&e, None))?;
        let t = self.now();
        self.with(id, |x| x.history.push(Step { at: t, status: x.status.clone(), note: Some("Cancel requested".into()) }));
        self.save(host, "cancel", Some(id));
        Ok(())
    }

    /// Status from the broker for an order this app sent.
    pub fn update(&self, host: &dyn BookHost, s: &OrderStatus) {
        let t = self.now();
        let outcome = {
            let mut list = self.list.lock().unwrap();
            let Some(p) = list.iter_mut().find(|p| p.order_id == Some(s.order_id)) else { return };
            if !is_open(&p.status) {
                return;
            }
            if let Some(f) = s.filled.filter(|f| f.is_finite()) {
                p.filled = f;
            }
            if let Some(a) = s.avg_price.filter(|a| a.is_finite() && *a > 0.0) {
                p.avg_price = Some(a);
            }
            let next = match s.status.as_str() {
                "Filled" => "filled",
                "Cancelled" | "ApiCancelled" => {
                    if p.filled > 0.0 {
                        "partly filled"
                    } else {
                        "cancelled"
                    }
                }
                "Inactive" => "failed",
                _ => "working",
            };
            if next == p.status {
                ("progress", p.id.clone())
            } else {
                let note = (next == "working").then(|| format!("{} at IBKR", s.status));
                set(p, next, note.as_deref(), t);
                (next, p.id.clone())
            }
        };
        self.save(host, outcome.0, Some(&outcome.1));
    }

    /// An error from the broker about one of this app's orders.
    pub fn fail(&self, host: &dyn BookHost, order_id: i64, message: &str) {
        let t = self.now();
        let id = {
            let mut list = self.list.lock().unwrap();
            let Some(p) = list.iter_mut().find(|p| p.order_id == Some(order_id)) else { return };
            if !is_open(&p.status) {
                return;
            }
            set(p, "failed", Some(message), t);
            p.id.clone()
        };
        self.save(host, "failed", Some(&id));
    }

    fn expire(&self, host: &dyn BookHost) {
        let t = self.now();
        let mut changed = false;
        for p in self.list.lock().unwrap().iter_mut() {
            if p.status == "proposed" && t - p.created_at > EXPIRE_MS {
                set(p, "expired", Some("Not confirmed within 15 minutes"), t);
                changed = true;
            }
        }
        if changed {
            self.save(host, "expired", None);
        }
    }
}

fn set(p: &mut Proposal, status: &str, note: Option<&str>, at: i64) {
    p.status = status.into();
    p.history.push(Step { at, status: status.into(), note: note.map(String::from) });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trading::guard::tests::{ctx, opt_ctx, spread, NOW};
    use std::sync::atomic::{AtomicI64, Ordering};

    struct Host {
        ctx: Ctx,
        broker: bool,
        sent: Mutex<Vec<Value>>,
        changes: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl BookHost for Host {
        async fn context(&self, _order: &Order) -> Ctx {
            self.ctx.clone()
        }
        fn can_trade(&self) -> bool {
            self.broker
        }
        async fn submit_order(&self, request: OrderRequest) -> Result<i64, String> {
            self.sent.lock().unwrap().push(serde_json::to_value(request).unwrap());
            Ok(42)
        }
        async fn cancel_order(&self, order_id: i64) -> Result<(), String> {
            self.sent.lock().unwrap().push(json!(["cancel", order_id]));
            Ok(())
        }
        fn changed(&self, what: &str, _proposal: Option<&Proposal>) {
            self.changes.lock().unwrap().push(what.into());
        }
    }

    fn host(ctx: Ctx, broker: bool) -> Host {
        Host { ctx, broker, sent: Mutex::new(vec![]), changes: Mutex::new(vec![]) }
    }

    fn book_at(clock: Arc<AtomicI64>) -> ProposalBook {
        ProposalBook::new(Arc::new(Storage::memory(json!({}))), false, Box::new(move || clock.load(Ordering::SeqCst)))
    }

    fn book() -> ProposalBook {
        book_at(Arc::new(AtomicI64::new(NOW)))
    }

    fn claude() -> Source {
        Source { kind: "assistant".into(), name: "Claude".into() }
    }

    fn buy(quantity: i64) -> Value {
        json!({ "symbol": "AAPL", "side": "buy", "quantity": quantity, "limitPrice": 229.5, "reason": "test" })
    }

    #[tokio::test]
    async fn propose_confirm_fill_only_confirm_reaches_the_broker() {
        let h = host(ctx(), true);
        let b = book();
        let p = b.propose(&h, claude(), &buy(4)).await.unwrap();
        assert_eq!(p.status, "proposed");
        assert!(h.sent.lock().unwrap().is_empty(), "proposing sends nothing");
        b.confirm(&h, &p.id).await.unwrap();
        assert_eq!(
            h.sent.lock().unwrap()[0],
            json!({ "kind": "stock", "symbol": "AAPL", "side": "buy", "quantity": 4.0, "limitPrice": 229.5, "tif": "DAY", "legs": null,
                    "multiplier": null, "account": "DU123456", "ref": format!("firn:{}", &p.id[..8]) })
        );
        assert_eq!(b.get(&p.id).unwrap().status, "sending");
        assert!(b.confirm(&h, &p.id).await.is_err(), "can't be sent twice");
        b.update(&h, &OrderStatus { order_id: 42, status: "Submitted".into(), filled: Some(0.0), avg_price: None });
        assert_eq!(b.get(&p.id).unwrap().status, "working");
        b.update(&h, &OrderStatus { order_id: 42, status: "Filled".into(), filled: Some(4.0), avg_price: Some(229.4) });
        let done = b.get(&p.id).unwrap();
        assert_eq!(done.status, "filled");
        assert_eq!(done.avg_price, Some(229.4));
        assert_eq!(done.history.iter().map(|s| s.status.as_str()).collect::<Vec<_>>(), ["proposed", "sending", "working", "filled"]);
        assert!((b.sent_today() - 918.0).abs() < 1e-9);
        assert_eq!(h.changes.lock().unwrap().first().map(String::as_str), Some("proposed"));
    }

    #[tokio::test]
    async fn checks_run_again_at_confirm_and_the_daily_limit_counts() {
        let h = host(ctx(), true);
        let b = book();
        let a = b.propose(&h, claude(), &buy(4)).await.unwrap();
        let c = b.propose(&h, claude(), &buy(4)).await.unwrap();
        for _ in 0..5 {
            let p = b.propose(&h, claude(), &buy(4)).await.unwrap();
            b.confirm(&h, &p.id).await.unwrap();
        }
        // 5 × 918 = 4590 sent; one more would pass 5000.
        let late = b.confirm(&h, &a.id).await.unwrap_err();
        assert!(late["problems"].as_array().unwrap().iter().any(|t| t.as_str().unwrap().contains("per day")));
        assert_eq!(b.get(&a.id).unwrap().status, "proposed", "still waiting, not sent");
        assert!(b.decline(&h, &c.id).is_ok());
        assert_eq!(b.get(&c.id).unwrap().status, "declined");
    }

    #[tokio::test]
    async fn failing_proposals_are_not_kept_old_ones_expire_errors_and_cancels() {
        let clock = Arc::new(AtomicI64::new(NOW));
        let h = host(ctx(), true);
        let b = book_at(clock.clone());
        let bot = || Source { kind: "bot".into(), name: "My bot".into() };
        let bad = b.propose(&h, bot(), &buy(100)).await.unwrap_err();
        assert!(bad["problems"].as_array().unwrap().iter().any(|t| t.as_str().unwrap().contains("per order")));
        assert!(b.all(&h).is_empty());
        let p = b.propose(&h, bot(), &buy(1)).await.unwrap();
        clock.store(NOW + 16 * 60_000, Ordering::SeqCst);
        assert_eq!(b.all(&h)[0].status, "expired");
        assert!(b.confirm(&h, &p.id).await.is_err());
        clock.store(NOW, Ordering::SeqCst);
        let q = b.propose(&h, bot(), &buy(1)).await.unwrap();
        b.confirm(&h, &q.id).await.unwrap();
        b.update(&h, &OrderStatus { order_id: 42, status: "Submitted".into(), filled: None, avg_price: None });
        b.cancel(&h, &q.id).await.unwrap();
        assert_eq!(h.sent.lock().unwrap().last().unwrap(), &json!(["cancel", 42]));
        b.update(&h, &OrderStatus { order_id: 42, status: "Cancelled".into(), filled: Some(0.0), avg_price: None });
        assert_eq!(b.get(&q.id).unwrap().status, "cancelled");
        b.fail(&h, 42, "too late");
        assert_eq!(b.get(&q.id).unwrap().status, "cancelled", "finished orders stay finished");
    }

    #[tokio::test]
    async fn without_a_broker_nothing_is_sent() {
        let h = host(ctx(), false);
        let b = book();
        let p = b.propose(&h, claude(), &buy(1)).await.unwrap();
        assert!(b.confirm(&h, &p.id).await.is_err());
        assert_eq!(b.get(&p.id).unwrap().status, "proposed");
    }

    #[tokio::test]
    async fn an_option_proposal_goes_to_the_broker_with_its_legs() {
        let h = host(opt_ctx(), true);
        let b = book();
        let p = b.propose(&h, Source { kind: "assistant".into(), name: "Options Scout".into() }, &spread(json!({}))).await.unwrap();
        assert_eq!(p.order.kind.as_deref(), Some("option"));
        assert_eq!(p.max_loss, Some(680.0));
        b.confirm(&h, &p.id).await.unwrap();
        let sent = h.sent.lock().unwrap()[0].clone();
        assert_eq!(sent["kind"], "option");
        let legs: Vec<String> = sent["legs"].as_array().unwrap().iter().map(|l| format!("{} {}{}", l["action"].as_str().unwrap(), l["strike"], l["right"].as_str().unwrap())).collect();
        assert_eq!(legs, ["buy 230.0C", "sell 240.0C"]);
        assert_eq!(sent["multiplier"], 100.0);
    }

    #[tokio::test]
    async fn saved_proposals_come_back_closed() {
        let storage = Arc::new(Storage::memory(json!({})));
        let h = host(ctx(), true);
        let first = ProposalBook::new(storage.clone(), true, Box::new(|| NOW));
        let p = first.propose(&h, claude(), &buy(1)).await.unwrap();
        let json = serde_json::to_value(&p).unwrap();
        assert_eq!(json["limitPrice"], 229.5);
        assert!(json.get("kind").is_none() && json.get("sentAt").is_none());
        let again = ProposalBook::new(storage, true, Box::new(|| NOW));
        assert_eq!(again.get(&p.id).unwrap().status, "expired");
    }
}
