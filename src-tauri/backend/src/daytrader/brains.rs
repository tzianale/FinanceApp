//! Brains: what decides buy, sell or hold. Every brain answers a snapshot
//! with `{ action, quantity, limitPrice, reason }`, so Claude, a rule set and
//! your own model are interchangeable. The risk gate checks every decision,
//! whoever made it. The snapshot format is documented in docs/bots.md.

use crate::claude::ask_json;
use crate::util::{js_num, round2};
use anthropic::types::beta::messages::BetaEffortLevel;
use anthropic::Client;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

#[async_trait]
pub trait Decide: Send + Sync {
    async fn decide(&self, snapshot: &Value) -> Result<Value, String>;
}

#[derive(Clone)]
pub struct Brain {
    pub id: String,
    pub name: String,
    pub decider: Arc<dyn Decide>,
}

impl Brain {
    pub async fn decide(&self, snapshot: &Value) -> Result<Value, String> {
        self.decider.decide(snapshot).await
    }
}

/// A plain rule set to compare the others with: buy pullbacks in an
/// uptrend above VWAP, sell when the trend breaks or RSI runs hot.
pub struct Rules;

fn hold(reason: String) -> Value {
    json!({ "action": "hold", "reason": reason })
}

#[async_trait]
impl Decide for Rules {
    async fn decide(&self, s: &Value) -> Result<Value, String> {
        let i = &s["indicators"];
        let two = |k: &str| i[k].as_f64().map(|v| js_num(round2(v))).unwrap_or_else(|| "null".into());
        let (vwap, ema9, ema21) = (two("vwap"), two("ema9"), two("ema21"));
        let price = s["price"].as_f64().unwrap_or(0.0);
        let limit = |side: &str| round2(price * if side == "buy" { 1.001 } else { 0.999 });
        let rsi = i["rsi14"].as_f64();
        let bars = i["bars"].as_f64().unwrap_or(0.0);
        let Some(rsi) = rsi.filter(|_| bars >= 21.0) else { return Ok(hold("Not enough bars yet for the indicators.".into())) };
        let above = i["aboveVwap"] == true;
        let trend = i["trend"].as_str().unwrap_or("unknown");
        let shares = s["position"]["shares"].as_f64().unwrap_or(0.0);
        let rsi_text = js_num(rsi);
        if shares > 0.0 {
            if trend == "down" || !above {
                let reason = format!("Trend broke (EMA9 {ema9} vs EMA21 {ema21}, price {} VWAP {vwap}).", if above { "above" } else { "below" });
                return Ok(json!({ "action": "sell", "quantity": shares, "limitPrice": limit("sell"), "reason": reason }));
            }
            if rsi > 75.0 {
                return Ok(json!({ "action": "sell", "quantity": shares, "limitPrice": limit("sell"), "reason": format!("RSI {rsi_text} is overbought; taking the gain.") }));
            }
            return Ok(hold(format!("Uptrend intact, RSI {rsi_text}.")));
        }
        if trend == "up" && above && rsi > 45.0 && rsi < 65.0 {
            let quantity = (s["limits"]["maxPositionValue"].as_f64().unwrap_or(0.0) / price).floor();
            if quantity < 1.0 {
                return Ok(hold("Position limit is below one share.".into()));
            }
            return Ok(json!({ "action": "buy", "quantity": quantity, "limitPrice": limit("buy"), "reason": format!("Uptrend (EMA9 over EMA21), above VWAP {vwap}, RSI {rsi_text} leaves room.") }));
        }
        Ok(hold(format!("No setup: trend {trend}, {} VWAP, RSI {rsi_text}.", if above { "above" } else { "below" })))
    }
}

pub fn rules_brain() -> Brain {
    Brain { id: "rules".into(), name: "Trend rules".into(), decider: Arc::new(Rules) }
}

/// Your own model, running on this computer: the snapshot is POSTed as JSON
/// and the answer is a decision in the same JSON shape.
pub struct Http {
    url: String,
    client: reqwest::Client,
}

#[async_trait]
impl Decide for Http {
    async fn decide(&self, snapshot: &Value) -> Result<Value, String> {
        let res = self.client.post(&self.url).json(snapshot).send().await.map_err(|e| if e.is_timeout() { "Your model didn't answer in 10 seconds.".to_string() } else { format!("Can't reach your model: {e}") })?;
        if !res.status().is_success() {
            return Err(format!("Your model answered {}.", res.status().as_u16()));
        }
        res.json().await.map_err(|_| "Your model's answer isn't JSON.".to_string())
    }
}

pub fn http_brain(url: &str) -> Brain {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(10)).no_proxy().build().expect("an HTTP client");
    Brain { id: "http".into(), name: "My model".into(), decider: Arc::new(Http { url: url.into(), client }) }
}

const CLAUDE_SYSTEM: &str = "You are the decision maker of an intraday trading bot on an Interactive Brokers paper account. Each time you are called you get a snapshot of one stock: price, today's bars, indicators, the bot's position in it, its profit and loss today, how much time is left before the close, and your recent decisions. Answer with one decision: buy, sell or hold.

How to decide:
- Trade only clear setups; holding is the right answer most of the time. Every round trip costs the spread and commissions.
- Long only: sell only shares the bot holds, never short.
- Use limit prices within 0.3% of the current price so they fill. Buys at or slightly above the price, sells at or slightly below.
- Size buys within maxPositionValue minus what the bot already holds.
- Respect the trend and VWAP; cut losers early rather than averaging down.
- Be consistent with your recent decisions unless the picture changed.
- When little time is left before the close, don't open new positions.

The app enforces the risk limits whatever you answer, so keep to them rather than testing them. Give the reason in one or two plain sentences, citing the numbers that drove the decision.";

fn claude_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "action": { "type": "string", "enum": ["buy", "sell", "hold"] },
            "quantity": { "type": "integer", "description": "Shares; 0 for hold." },
            "limit_price": { "type": "number", "description": "Limit price; 0 for hold." },
            "reason": { "type": "string" },
        },
        "required": ["action", "quantity", "limit_price", "reason"],
        "additionalProperties": false,
    })
}

/// Claude as a DayTrader brain: one request per stock per decision, with the answer held to a JSON schema.
pub struct ClaudeDecider {
    client: Client,
    model: String,
}

#[async_trait]
impl Decide for ClaudeDecider {
    async fn decide(&self, snapshot: &Value) -> Result<Value, String> {
        let answer = ask_json(&self.client, &self.model, CLAUDE_SYSTEM, snapshot.to_string(), claude_schema(), BetaEffortLevel::Low, 4000).await?;
        let Some(d) = answer else { return Ok(json!({ "action": "hold", "reason": "Claude declined to decide; holding." })) };
        Ok(json!({ "action": d["action"], "quantity": d["quantity"], "limitPrice": d["limit_price"], "reason": d["reason"] }))
    }
}

pub fn claude_brain(client: Client, model: String) -> Brain {
    let name = if model.contains("haiku") {
        "Claude Haiku"
    } else if model.contains("sonnet") {
        "Claude Sonnet"
    } else {
        "Claude Opus"
    };
    Brain { id: "claude".into(), name: name.into(), decider: Arc::new(ClaudeDecider { client, model }) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daytrader::indicators::{indicators, Bar};
    use crate::daytrader::mandate::parse_decision;
    use anthropic::transport::mock::MockHttpClient;
    use anthropic::types::beta::messages::BetaMessage;

    #[tokio::test]
    async fn rules_a_local_model_and_claude() {
        let t0 = 1_797_865_200_000;
        let bars: Vec<Bar> = (0..30)
            .map(|i| {
                let f = i as f64;
                Bar { time: t0 + i * 300_000, open: 100.0 + f * 0.2, high: 100.4 + f * 0.2, low: 99.8 + f * 0.2, close: 100.0 + f * 0.2 + if i % 3 == 0 { -0.3 } else { 0.1 }, volume: 10.0 }
            })
            .collect();
        let ind = indicators(&bars, t0);
        let snap = json!({ "price": ind["last"], "indicators": ind, "position": { "shares": 0 }, "limits": { "maxPositionValue": 1000 } });
        let d = rules_brain().decide(&snap).await.unwrap();
        assert!(["buy", "hold"].contains(&d["action"].as_str().unwrap()));
        assert!(parse_decision(&d).is_ok());

        // A local model on a port of our own.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap();
            let request = String::from_utf8_lossy(&buf[..n]).to_string();
            let body = r#"{"action":"hold","reason":"mine"}"#;
            sock.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            request
        });
        let d = http_brain(&format!("http://127.0.0.1:{port}/decide")).decide(&json!({ "symbol": "AAPL" })).await.unwrap();
        assert_eq!(d, json!({ "action": "hold", "reason": "mine" }));
        assert!(server.await.unwrap().contains("\"symbol\":\"AAPL\""));

        let api = MockHttpClient::new();
        api.push_message(BetaMessage::mock(r#"{"action":"buy","quantity":3,"limit_price":100.1,"reason":"setup"}"#));
        let brain = claude_brain(api.client(), "claude-sonnet-5-5".into());
        assert_eq!(brain.name, "Claude Sonnet");
        assert_eq!(brain.decide(&json!({})).await.unwrap(), json!({ "action": "buy", "quantity": 3, "limitPrice": 100.1, "reason": "setup" }));
        let request = api.last_request().json();
        assert_eq!((request["output_config"]["effort"].as_str(), request["max_tokens"].as_i64(), request["fallbacks"].as_str()), (Some("low"), Some(4000), Some("default")));
    }
}
