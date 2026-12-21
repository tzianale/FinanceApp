//! The backend as the shell sees it: `call(method, args)` with the pages'
//! method names, and events on named channels. Replaces the Node sidecar's
//! HTTP API with the same handlers, in-process.

use crate::claude::host::AssistantHost;
use crate::csv::export_csv;
use crate::daytrader::brains::{http_brain, rules_brain};
use crate::daytrader::session::{DayTrader, DayTraderEvent};
use crate::feed::demo::DemoFeed;
use crate::feed::ibkr::IbkrFeed;
use crate::feed::Feed;
use crate::manager::{Event, Manager};
use crate::storage::Storage;
use crate::summary::Notice;
use crate::text::{alert_notice, daytrader_stopped_notice, fill_notice, menu_bar_title, menu_stock_lines, proposal_notice, status_label, tooltip};
use crate::util::now_ms;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};

pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub struct Config {
    pub data_dir: PathBuf,
    pub demo: bool,
    /// Whether the OS keychain works, so the key can be kept.
    pub keychain: bool,
}

pub struct Backend {
    manager: Arc<Manager>,
    assistant: Arc<AssistantHost>,
    daytrader: Arc<DayTrader>,
    emit: Emit,
    started: AtomicBool,
    /// FIRN_STARTUP_PROBE=1: stderr gets the time the first get-state was answered.
    probe: AtomicBool,
}

fn arg(args: &Value, i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Null)
}

fn text(v: &Value) -> String {
    crate::util::to_text(v)
}

impl Backend {
    pub fn new(config: Config, emit: Emit) -> Arc<Self> {
        let storage = Arc::new(Storage::open(&config.data_dir, if config.demo { "demo" } else { "config" }));
        let demo = config.demo;
        let manager = Manager::new(
            demo,
            storage.clone(),
            Box::new(move |tx, symbols, ibkr| if demo { DemoFeed::new(tx, symbols) as Arc<dyn Feed> } else { IbkrFeed::new(tx, symbols, ibkr) as Arc<dyn Feed> }),
        );
        Arc::new_cyclic(|me: &Weak<Backend>| {
            let me_ = me.clone();
            let assistant = AssistantHost::new(storage.clone(), manager.clone(), config.keychain, {
                let emit = emit.clone();
                Arc::new(move |event| emit("assistant-event", event))
            });
            let host = Arc::downgrade(&assistant);
            let daytrader = DayTrader::new(
                manager.clone(),
                storage.clone(),
                Box::new(move |mandate| match mandate.brain.as_str() {
                    "rules" => Ok(rules_brain()),
                    "http" => Ok(http_brain(&mandate.url)),
                    _ => host.upgrade().ok_or("The app is closing.")?.claude_brain(),
                }),
                !config.demo,
                Arc::new(move |event| {
                    if let Some(b) = me_.upgrade() {
                        b.daytrader_event(event);
                    }
                }),
            );
            let me_ = me.clone();
            manager.on(Arc::new(move |event| {
                if let Some(b) = me_.upgrade() {
                    b.manager_event(event);
                }
            }));
            Backend {
                manager,
                assistant,
                daytrader,
                emit,
                started: AtomicBool::new(false),
                probe: AtomicBool::new(std::env::var("FIRN_STARTUP_PROBE").as_deref() == Ok("1")),
            }
        })
    }

    /// Connects the feed; call inside the async runtime.
    pub fn start(&self) {
        if !self.started.swap(true, Ordering::SeqCst) {
            self.manager.start();
        }
    }

    pub fn shutdown(&self) {
        self.manager.stop();
    }

    fn notify(&self, notice: Option<Notice>, only_if_unfocused: bool) {
        if let Some(n) = notice {
            (self.emit)("notify", json!({ "title": n.title, "body": n.body, "onlyIfUnfocused": only_if_unfocused }));
        }
    }

    pub fn tray_state(&self) -> Value {
        let label = status_label(&self.manager.status());
        let stocks = self.manager.get_stocks();
        json!({
            "tooltip": tooltip(&stocks, label),
            "title": menu_bar_title(&stocks),
            "lines": menu_stock_lines(&stocks),
            "statusLabel": label,
            "prefs": self.manager.get_app_prefs(),
        })
    }

    fn manager_event(&self, event: &Event) {
        match event {
            Event::Updated(stocks) => {
                self.daytrader.on_prices(stocks);
                (self.emit)("stock-update", json!(stocks));
                (self.emit)("tray", self.tray_state());
            }
            Event::Status(status) => {
                (self.emit)("status", json!(status));
                (self.emit)("tray", self.tray_state());
            }
            Event::Portfolio(p) => (self.emit)("portfolio-update", p.clone()),
            Event::Alert(a) => self.notify(Some(alert_notice(a)), false),
            Event::Fill(trade) => {
                if self.manager.get_app_prefs()["notifyFills"] == true {
                    self.notify(Some(fill_notice(trade)), false);
                }
            }
            Event::Summary(n) => {
                if self.manager.get_app_prefs()["dailySummary"] == true {
                    self.notify(Some(n.clone()), false);
                }
            }
            Event::Trading(state) => {
                (self.emit)("trading-update", state.clone());
                self.notify(proposal_notice(&state["change"]), true);
                if state["change"]["proposal"].is_object() {
                    self.daytrader.on_proposal(&state["change"]["proposal"]);
                }
            }
        }
    }

    fn daytrader_event(&self, event: DayTraderEvent) {
        match event {
            DayTraderEvent::Change(state) => (self.emit)("daytrader-update", state),
            DayTraderEvent::Stopped { reason, review } => self.notify(Some(daytrader_stopped_notice(&reason, &review)), true),
        }
    }

    /// One call from the pages (or the shell, for the shell-only methods).
    pub async fn call(&self, method: &str, args: Value) -> Result<Value, String> {
        let m = &self.manager;
        Ok(match method {
            "get-state" => {
                if self.probe.swap(false, Ordering::SeqCst) {
                    eprintln!("startup-probe {}", now_ms());
                }
                json!({
                    "stocks": m.get_stocks(),
                    "status": m.status(),
                    "settings": m.get_settings(),
                    "appPrefs": m.get_app_prefs(),
                    "loginItemsSupported": true, // the shell's autostart works on every platform
                })
            }
            "set-app-prefs" => {
                let prefs = m.set_app_prefs(&arg(&args, 0));
                (self.emit)("app-prefs", prefs.clone());
                (self.emit)("tray", self.tray_state());
                prefs
            }
            "add-stock" => m.add_stock(&arg(&args, 0)),
            "remove-stock" => {
                m.remove_stock(&text(&arg(&args, 0)));
                Value::Null
            }
            "update-settings" => m.update_settings(&arg(&args, 0)),
            "get-portfolio" => m.get_portfolio(),
            "set-alert" => m.set_alert(&text(&arg(&args, 0)), &arg(&args, 1)),
            "get-history" => m.get_history(&text(&arg(&args, 0)), &text(&arg(&args, 1))).await,
            "search-symbols" => m.search_symbols(&arg(&args, 0)).await,
            "get-option-chain" => m.get_option_chain(&arg(&args, 0), &arg(&args, 1)).await,
            "get-trading" => m.get_trading(),
            "set-trading-limits" => m.set_trading_limits(&arg(&args, 0)),
            // Only the window's Send button reaches this; the assistant has no path to it.
            "confirm-proposal" => m.confirm_proposal(&text(&arg(&args, 0))).await,
            "decline-proposal" => m.decline_proposal(&text(&arg(&args, 0))),
            "cancel-proposal" => m.cancel_proposal(&text(&arg(&args, 0))).await,
            "assistant-state" => self.assistant.state(),
            "daytrader-state" => self.daytrader.state(),
            "daytrader-start" => {
                let mandate = Some(arg(&args, 0)).filter(Value::is_object).unwrap_or_else(|| json!({}));
                self.daytrader.start(&mandate).await
            }
            "daytrader-stop" => self.daytrader.stop("Stopped by you.", arg(&args, 0) != Value::Bool(false)).await,
            "daytrader-decide-now" => {
                self.daytrader.run_cycle().await;
                json!({ "ok": true })
            }
            "scout-options" => {
                let request = Some(arg(&args, 0)).filter(Value::is_object).unwrap_or_else(|| json!({}));
                self.assistant.scout(&request).await
            }
            "scout-propose" => self.assistant.propose_scout_pick(&text(&arg(&args, 0))).await,
            "assistant-ask" => self.assistant.ask(&text(&arg(&args, 0))),
            "assistant-stop" => {
                self.assistant.stop();
                Value::Null
            }
            "assistant-reset" => self.assistant.reset(),
            "assistant-set-model" => self.assistant.set_model(&text(&arg(&args, 0))),
            "scan-market" => m.scan_market(&text(&arg(&args, 0)), &text(&arg(&args, 1))).await,
            // Shell-only: the shell keeps the key in the OS keychain and hands it over here.
            "set-key" => match arg(&args, 0) {
                Value::Null => self.assistant.set_key(None),
                key => self.assistant.set_key(Some(&text(&key))),
            },
            // Shell-only: the shell shows the save dialog and writes the file.
            "csv-file" => match export_csv(&text(&arg(&args, 0)), &m.get_portfolio(), now_ms()) {
                Some((filename, text)) => json!({ "filename": filename, "text": text }),
                None => Value::Null,
            },
            "tray-state" => self.tray_state(),
            _ => return Err(format!("Unknown method: {method}")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[tokio::test]
    async fn the_demo_through_the_facade() {
        let dir = tempfile::tempdir().unwrap();
        let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
        let e = events.clone();
        let b = Backend::new(Config { data_dir: dir.path().into(), demo: true, keychain: true }, Arc::new(move |ch, v| e.lock().unwrap().push((ch.to_string(), v))));
        b.start();
        tokio::time::sleep(std::time::Duration::from_millis(2000)).await;
        let state = b.call("get-state", json!([])).await.unwrap();
        assert!(!state["stocks"].as_array().unwrap().is_empty());
        assert_eq!(state["loginItemsSupported"], true);
        assert!(b.call("rm-rf", json!([])).await.unwrap_err().contains("Unknown method"));
        assert_eq!(b.call("set-key", json!(["nope"])).await.unwrap()["ok"], false);
        assert_eq!(b.call("assistant-ask", json!(["hi"])).await.unwrap()["error"], "Add your Anthropic API key in Settings first.");
        let tray = b.call("tray-state", json!([])).await.unwrap();
        assert!(tray["lines"].as_array().is_some_and(|l| !l.is_empty()));
        assert!(b.call("csv-file", json!(["positions"])).await.unwrap()["filename"].as_str().unwrap().ends_with(".csv"));
        b.call("set-trading-limits", json!([{ "enabled": true }])).await.unwrap();
        let started = b.call("daytrader-start", json!([{ "symbols": ["AAPL"], "brain": "rules", "intervalMin": 30 }])).await.unwrap();
        assert_eq!(started["ok"], true, "{started}");
        b.call("daytrader-stop", json!([])).await.unwrap();
        let channels: std::collections::HashSet<String> = events.lock().unwrap().iter().map(|e| e.0.clone()).collect();
        for ch in ["stock-update", "status", "tray", "trading-update", "daytrader-update"] {
            assert!(channels.contains(ch), "no {ch} event: {channels:?}");
        }
        b.shutdown();
        assert!(dir.path().join("demo.json").exists());
    }
}
