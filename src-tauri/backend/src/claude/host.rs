//! Backend side of the assistant: the API key (handed over by the shell,
//! which keeps it in the OS keychain), the chosen model, one conversation,
//! and a transcript the window can redraw after navigating.

use super::assistant::{AskEvent, Assistant};
use super::scout::rank_candidates;
use super::{client, is_model, models_json, DEFAULT_MODEL};
use crate::manager::Manager;
use crate::storage::Storage;
use crate::util::js_round;
use anthropic::Client;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock, Mutex, Weak};

/// Shown while no key is set after the move from Electron, which left the old key unreadable.
pub const KEY_MOVED_MESSAGE: &str =
    "Firn AI moved to a new engine and can't read your saved API key. Paste it once more on the Settings page; it's now kept in your system keychain.";

static KEY_PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^sk-ant-[\w-]{20,}$").unwrap());

pub type Send = Arc<dyn Fn(Value) + std::marker::Send + Sync>;

pub struct AssistantHost {
    me: Weak<AssistantHost>,
    storage: Arc<Storage>,
    manager: Arc<Manager>,
    send: Send,
    /// Whether the shell can keep the key in the OS keychain.
    key_store_available: bool,
    key: Mutex<Option<String>>,
    assistant: Mutex<Option<Arc<Assistant>>>,
    transcript: Arc<Mutex<Vec<Value>>>,
    last_scout: Mutex<Option<Value>>,
}

impl AssistantHost {
    pub fn new(storage: Arc<Storage>, manager: Arc<Manager>, key_store_available: bool, send: Send) -> Arc<Self> {
        Arc::new_cyclic(|me| AssistantHost {
            me: me.clone(),
            storage,
            manager,
            send,
            key_store_available,
            key: Mutex::new(None),
            assistant: Mutex::new(None),
            transcript: Arc::new(Mutex::new(Vec::new())),
            last_scout: Mutex::new(None),
        })
    }

    pub fn model(&self) -> String {
        match self.storage.get_value("assistantModel") {
            Some(Value::String(m)) if is_model(&m) => m,
            _ => DEFAULT_MODEL.into(),
        }
    }

    fn key(&self) -> Option<String> {
        self.key.lock().unwrap().clone()
    }

    /// The error to show when no key is set.
    fn no_key(&self, fallback: &str) -> String {
        if self.storage.get_value("keyMoved") == Some(Value::Bool(true)) {
            KEY_MOVED_MESSAGE.into()
        } else {
            fallback.into()
        }
    }

    fn client(&self) -> Result<Client, String> {
        client(&self.key().ok_or_else(|| self.no_key("Add a Claude API key on the Assistant page first."))?)
    }

    pub fn state(&self) -> Value {
        json!({
            "configured": self.key().is_some(),
            "canStoreKey": self.key_store_available,
            "keyProtection": "keychain",
            "model": self.model(),
            "models": models_json(),
            "busy": self.assistant.lock().unwrap().as_ref().is_some_and(|a| a.busy()),
            "transcript": *self.transcript.lock().unwrap(),
        })
    }

    /// From the shell: the key it keeps in the keychain, or null to forget it.
    pub fn set_key(&self, key: Option<&str>) -> Value {
        match key {
            None => *self.key.lock().unwrap() = None,
            Some(key) => {
                let clean = key.trim();
                if !KEY_PATTERN.is_match(clean) {
                    return json!({ "ok": false, "error": "That doesn't look like an Anthropic API key. It starts with sk-ant-." });
                }
                if !self.key_store_available {
                    return json!({ "ok": false, "error": "This system can't store the key safely." });
                }
                *self.key.lock().unwrap() = Some(clean.to_string());
                if self.storage.get_value("keyMoved") == Some(Value::Bool(true)) {
                    self.storage.set_value("keyMoved", json!(false));
                }
            }
        }
        if let Some(a) = self.assistant.lock().unwrap().take() {
            a.stop();
        }
        json!({ "ok": true, "state": self.state() })
    }

    pub fn set_model(&self, model: &str) -> Value {
        if !is_model(model) {
            return json!({ "ok": false, "error": "Unknown model." });
        }
        self.storage.set_value("assistantModel", json!(model));
        // Keep the conversation; the next question goes to the new model.
        if let Some(a) = self.assistant.lock().unwrap().as_ref() {
            a.set_model(model);
        }
        json!({ "ok": true, "state": self.state() })
    }

    /// Options Scout: the app finds and prices candidates; Claude, when a key
    /// is set, ranks and explains them. The last result is kept so a pick can
    /// become an order ticket with the app's own numbers.
    pub async fn scout(&self, request: &Value) -> Value {
        let mut result = self.manager.scout_options(request).await;
        if result["ok"] != true {
            return result;
        }
        *self.last_scout.lock().unwrap() = Some(result.clone());
        let o = result.as_object_mut().unwrap();
        if o["candidates"].as_array().is_none_or(|c| c.is_empty()) {
            o.insert("ranking".into(), Value::Null);
            return result;
        }
        let Some(key) = self.key() else {
            o.insert("ranking".into(), Value::Null);
            o.insert("rankError".into(), json!(self.no_key("Add a Claude API key on the Assistant page to get Claude's comparison.")));
            return result;
        };
        let snapshot = Value::Object(o.clone());
        let ranking = match client(&key) {
            Ok(c) => rank_candidates(&c, &self.model(), &snapshot).await,
            Err(e) => Err(e),
        };
        match ranking {
            Ok(r) => {
                o.insert("ranking".into(), r);
            }
            Err(e) => {
                o.insert("ranking".into(), Value::Null);
                o.insert("rankError".into(), json!(e));
            }
        }
        result
    }

    /// Claude as the DayTrader's decision maker, with the key and model chosen here.
    pub fn claude_brain(&self) -> Result<crate::daytrader::brains::Brain, String> {
        Ok(crate::daytrader::brains::claude_brain(self.client()?, self.model()))
    }

    /// Turns a scouted candidate into an order ticket for the user to check and send.
    pub async fn propose_scout_pick(&self, id: &str) -> Value {
        let (candidate, request) = {
            let last = self.last_scout.lock().unwrap();
            let Some(last) = last.as_ref() else { return json!({ "ok": false, "error": "That suggestion is no longer available. Run the scout again." }) };
            let c = last["candidates"].as_array().into_iter().flatten().find(|c| c["id"] == id).cloned();
            (c, last["request"].clone())
        };
        let Some(c) = candidate else { return json!({ "ok": false, "error": "That suggestion is no longer available. Run the scout again." }) };
        let legs: Vec<Value> =
            c["legs"].as_array().into_iter().flatten().map(|l| json!({ "action": l["action"], "right": l["right"], "strike": l["strike"], "expiry": l["expiry"] })).collect();
        let pop = js_round(c["pop"].as_f64().unwrap_or(0.0) * 100.0);
        let reason = format!(
            "{}, {} view over {}. Breakeven {}, chance of profit about {}%.",
            c["label"].as_str().unwrap_or(""),
            request["view"].as_str().unwrap_or(""),
            request["horizon"].as_str().unwrap_or(""),
            crate::util::js_num(c["breakeven"].as_f64().unwrap_or(0.0)),
            pop
        );
        let order = json!({
            "kind": "option", "symbol": c["symbol"], "strategy": c["strategy"], "quantity": c["contracts"], "limitPrice": c["net"], "tif": "DAY",
            "legs": legs, "reason": reason,
        });
        self.manager.propose_order("assistant", "Options Scout", &order).await
    }

    fn assistant(&self) -> Option<Arc<Assistant>> {
        let mut slot = self.assistant.lock().unwrap();
        if slot.is_none() {
            let key = self.key()?;
            let model = self.model();
            *slot = Some(Arc::new(Assistant::new(client(&key).ok()?, self.manager.clone(), Some(&model))));
        }
        slot.clone()
    }

    /// Starts answering; the answer arrives as assistant events.
    pub fn ask(&self, question: &str) -> Value {
        let Some(assistant) = self.assistant() else { return json!({ "ok": false, "error": self.no_key("Add your Anthropic API key in Settings first.") }) };
        if assistant.busy() {
            return json!({ "ok": false, "error": "Wait for the current answer to finish." });
        }
        let text: String = question.trim().chars().take(4000).collect();
        if text.is_empty() {
            return json!({ "ok": false, "error": "Type a question." });
        }
        let index = {
            let mut t = self.transcript.lock().unwrap();
            t.push(json!({ "role": "user", "text": text, "tools": [] }));
            t.push(json!({ "role": "assistant", "text": "", "tools": [], "proposals": [] }));
            t.len() - 1
        };
        let (transcript, send) = (self.transcript.clone(), self.send.clone());
        let turn_start = Arc::new(Mutex::new(0usize));
        let me = self.me.clone();
        tokio::spawn(async move {
            let on_event = move |event: AskEvent| {
                let reply = {
                    let mut t = transcript.lock().unwrap();
                    let Some(reply) = t.get_mut(index) else { return };
                    apply(reply, &event, &mut turn_start.lock().unwrap());
                    reply.clone()
                };
                let mut message = event.to_json();
                message["reply"] = reply;
                send(message);
            };
            assistant.ask(&text, &on_event).await;
            drop(me);
        });
        json!({ "ok": true })
    }

    pub fn stop(&self) {
        if let Some(a) = self.assistant.lock().unwrap().as_ref() {
            a.stop();
        }
    }

    pub fn reset(&self) -> Value {
        if let Some(a) = self.assistant.lock().unwrap().as_ref() {
            a.reset();
        }
        self.transcript.lock().unwrap().clear();
        self.state()
    }
}

/// Applies one event to the reply the window shows.
fn apply(reply: &mut Value, event: &AskEvent, turn_start: &mut usize) {
    let text = reply["text"].as_str().unwrap_or("").to_string();
    match event {
        AskEvent::Turn => {
            let mut t = text;
            if !t.is_empty() && !t.ends_with("\n\n") {
                t.push_str("\n\n");
            }
            *turn_start = t.len();
            reply["text"] = json!(t);
        }
        AskEvent::Text(delta) => reply["text"] = json!(text + delta),
        AskEvent::Retry => reply["text"] = json!(text.get(..*turn_start).unwrap_or(&text)),
        AskEvent::Proposal(id) => reply["proposals"].as_array_mut().unwrap().push(json!(id)),
        AskEvent::Tool { label, .. } => reply["tools"].as_array_mut().unwrap().push(json!(label)),
        AskEvent::Error(message) => reply["error"] = json!(message),
        AskEvent::Done { stopped } => {
            reply["text"] = json!(text.trim_end());
            if *stopped {
                reply["stopped"] = json!(true);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::claude::assistant::tests::demo_manager;

    fn host(available: bool) -> (Arc<AssistantHost>, Arc<Storage>) {
        let storage = Arc::new(Storage::memory(json!({})));
        let h = AssistantHost::new(storage.clone(), demo_manager(), available, Arc::new(|_| {}));
        (h, storage)
    }

    #[test]
    fn keys_bad_keys_and_the_moved_key_message() {
        let (h, storage) = host(true);
        assert_eq!(h.state()["configured"], false);
        assert_eq!(h.set_key(Some("nope"))["error"], "That doesn't look like an Anthropic API key. It starts with sk-ant-.");
        assert_eq!(h.set_key(Some(" sk-ant-api03-abcdefghijklmnopqrstuvwxyz "))["ok"], true);
        assert_eq!(h.state()["configured"], true);
        // The key is never written to the settings file.
        assert!(!storage.get_value("assistantKey").is_some_and(|v| !v.is_null()));
        h.set_key(None);
        storage.set_value("keyMoved", json!(true));
        assert_eq!(h.ask("hi")["error"], KEY_MOVED_MESSAGE);
        h.set_key(Some("sk-ant-api03-abcdefghijklmnopqrstuvwxyz"));
        assert_eq!(storage.get_value("keyMoved"), Some(json!(false)));
        let (weak, _) = host(false);
        assert_eq!(weak.set_key(Some("sk-ant-api03-abcdefghijklmnopqrstuvwxyz"))["error"], "This system can't store the key safely.");
        assert_eq!(h.set_model("gpt")["error"], "Unknown model.");
        assert_eq!(h.set_model("claude-haiku-5-5")["state"]["model"], "claude-haiku-5-5");
    }

    #[test]
    fn transcript_follows_the_events() {
        let mut reply = json!({ "role": "assistant", "text": "", "tools": [], "proposals": [] });
        let mut start = 0;
        for e in [AskEvent::Turn, AskEvent::Text("Hello".into()), AskEvent::Turn, AskEvent::Text("bro".into()), AskEvent::Retry, AskEvent::Text("ken ".into()), AskEvent::Done { stopped: true }] {
            apply(&mut reply, &e, &mut start);
        }
        assert_eq!(reply["text"], "Hello\n\nken");
        assert_eq!(reply["stopped"], true);
    }
}
