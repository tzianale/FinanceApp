//! The in-app assistant: Claude answers questions about the watchlist and the
//! IBKR account through read-only tools. Claude can propose an order
//! (propose_order), but nothing here can send one: only the user's click on
//! the ticket does, through the proposal book's confirm.

use super::{describe_error, describe_stream_error, keep_blocks, with_fallbacks, DEFAULT_MODEL};
use crate::history::RANGES;
use crate::manager::Manager;
use crate::scanner::{DISCOVER_MARKETS, SCANS};
use crate::util::{iso, js_round};
use anthropic::types::beta::messages::{
    BetaCacheControlEphemeral, BetaEffortLevel, BetaMessageParam, BetaOutputConfig, BetaStopReason, BetaTextBlockParam, BetaTool, BetaToolInputSchema,
    BetaToolResultBlockParam, BetaToolUnion, BetaToolUseBlock, MessageCreateParams,
};
use anthropic::Client;
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

const MAX_TURNS: usize = 12; // model calls per question, so a confused loop can't run up a bill
const MAX_RETRIES: usize = 2; // re-tries of one turn whose stream broke off

const SYSTEM: &str = "You are the assistant inside Firn AI, a desktop app that shows a stock watchlist and an Interactive Brokers (IBKR) account. You answer the user's questions about their watchlist, positions, orders, trades and the markets, using the tools to look up current data.

How to work:
- Look data up with the tools rather than guessing; numbers change by the second. Say which figures are delayed or closing prices when the data marks them so.
- Amounts keep their currency. Don't add amounts in different currencies unless the data gives a rate or a base-currency total.
- You can't send orders. You can propose one with propose_order when the user asks you to buy or sell something; the app then shows the user an order ticket, checks it against their limits, and only the user can send it. Trading is on a paper account only.
- Propose an order only when the user asked for a trade. One proposal per request unless they asked for several. Use a limit price close to the current price, and say in the reason why the order fits what the user asked.
- After proposing, tell the user to review the ticket and click Send if it's right. Never say an order was placed, filled or cancelled unless get_order_proposals shows it.
- If a proposal is refused by the checks, explain which check failed; don't try to get around a limit.
- You can explain, compare and point out risks such as concentration, but don't push the user to buy or sell. Make clear that it isn't financial advice when a question asks what to do with their money.
- Write for a desktop chat panel: short paragraphs, plain words, tables only when comparing several stocks. No headings for short answers.";

fn no_input() -> Value {
    json!({ "type": "object", "properties": {}, "required": [], "additionalProperties": false })
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

/// Tool definitions in the order the API sees them; keep it fixed so the prompt cache holds.
pub fn tools() -> Vec<(&'static str, &'static str, Value)> {
    let ranges: Vec<&str> = RANGES.iter().map(|r| r.id).collect();
    let scans: Vec<&str> = SCANS.iter().map(|s| s.0).collect();
    let markets: Vec<&str> = DISCOVER_MARKETS.iter().map(|m| m.key).collect();
    vec![
        ("get_watchlist", "The user's watchlist: each stock's last price, currency, change today, whether the price is delayed or a closing price, bid/ask, day and 52-week range, company, dividends and any alert set.", no_input()),
        ("get_portfolio", "The IBKR account: net liquidation, cash per currency, buying power, today's P/L, each position with quantity, cost, price, market value and unrealized P/L, totals per currency and in the base currency, and allocation by currency, industry and largest holdings.", no_input()),
        ("get_orders_and_trades", "Open orders (working or waiting) and recent trades with prices, commissions and realized P/L. IBKR only gives apps the latest trades, not the full history.", no_input()),
        (
            "get_account_history",
            "The account's daily value as recorded by this app while it ran (IBKR's API has no history of it). May be short or have gaps.",
            object(json!({ "range": { "type": "string", "enum": ["1M", "6M", "1Y", "All"], "description": "How far back." } }), &["range"]),
        ),
        (
            "get_price_history",
            "Price history of a stock on the watchlist: first and last price, change, high and low over the range, and a sample of closing prices.",
            object(
                json!({
                    "symbol": { "type": "string", "description": "Symbol exactly as on the watchlist, e.g. \"AAPL\" or \"SIX:NESN\"." },
                    "range": { "type": "string", "enum": ranges, "description": "1D, 1W, 1M, 6M, 1Y or 5Y." },
                }),
                &["symbol", "range"],
            ),
        ),
        (
            "search_symbols",
            "Find stocks by ticker or company name on IBKR. Returns symbols in the app's format and whether each is on the watchlist.",
            object(json!({ "query": { "type": "string", "description": "Ticker or company name, at most 40 characters." } }), &["query"]),
        ),
        (
            "scan_market",
            "Today's top gainers, top losers or most active stocks in one market, from IBKR's market scanner. Prices may be delayed.",
            object(
                json!({
                    "list": { "type": "string", "enum": scans },
                    "market": { "type": "string", "enum": markets, "description": "US, SIX (Zurich), LSE (London), XETRA (Frankfurt) or TSE (Tokyo)." },
                }),
                &["list", "market"],
            ),
        ),
        (
            "propose_order",
            "Propose a limit order for the user to review. Nothing is sent: the app shows a ticket, checks it (paper account, the user's value limits, price near the market, no short selling, stock on the watchlist or in the portfolio) and the user decides. Returns the proposal or the checks that failed.",
            object(
                json!({
                    "symbol": { "type": "string", "description": "Symbol as on the watchlist, e.g. \"AAPL\" or \"SIX:NESN\"." },
                    "side": { "type": "string", "enum": ["buy", "sell"] },
                    "quantity": { "type": "integer", "description": "Whole number of shares." },
                    "limit_price": { "type": "number", "description": "Limit price in the stock's currency." },
                    "time_in_force": { "type": "string", "enum": ["DAY", "GTC"], "description": "DAY ends at the close; GTC stays until filled or cancelled." },
                    "reason": { "type": "string", "description": "One or two sentences on why this order matches what the user asked." },
                }),
                &["symbol", "side", "quantity", "limit_price", "time_in_force", "reason"],
            ),
        ),
        ("get_order_proposals", "Recent order proposals and what happened to them: waiting for the user, declined, expired, working, filled, cancelled or failed. Also the user's trading limits.", no_input()),
    ]
}

fn api_tools() -> Vec<BetaToolUnion> {
    tools()
        .into_iter()
        .map(|(name, description, schema)| {
            let schema = BetaToolInputSchema::try_from(schema).expect("a valid tool schema");
            // Inputs stream as they're written; check_input validates them before a tool runs.
            BetaTool::new(name, schema).description(description).eager_input_streaming(true).into()
        })
        .collect()
}

/// Checks a tool input against the simple schemas above; returns an error or None.
pub fn check_input(name: &str, input: &Value) -> Option<String> {
    let Some((_, _, schema)) = tools().into_iter().find(|t| t.0 == name) else {
        return Some(format!("Unknown tool {name}."));
    };
    let Some(input) = input.as_object() else { return Some("The input must be an object.".into()) };
    for key in schema["required"].as_array().unwrap() {
        let key = key.as_str().unwrap();
        if !input.contains_key(key) {
            return Some(format!("Missing {key}."));
        }
    }
    for (key, value) in input {
        let Some(prop) = schema["properties"].get(key) else { return Some(format!("Unknown field {key}.")) };
        let kind = prop["type"].as_str().unwrap_or("string");
        let ok = match kind {
            "integer" => value.as_f64().is_some_and(|v| v.fract() == 0.0),
            "number" => value.as_f64().is_some_and(f64::is_finite),
            _ => value.is_string(),
        };
        if !ok {
            return Some(format!("{key} must be {}.", if kind == "integer" { "a whole number".to_string() } else { format!("a {kind}") }));
        }
        if let Some(options) = prop["enum"].as_array() {
            if !options.contains(value) {
                let list: Vec<&str> = options.iter().filter_map(Value::as_str).collect();
                return Some(format!("{key} must be one of {}.", list.join(", ")));
            }
        }
    }
    None
}

fn round(v: &Value, digits: i32) -> Value {
    match v.as_f64().filter(|x| x.is_finite()) {
        Some(x) => json!(js_round(x * 10f64.powi(digits)) / 10f64.powi(digits)),
        None => Value::Null,
    }
}

fn iso_of(v: &Value) -> Value {
    v.as_f64().filter(|x| x.is_finite()).map(|ms| json!(iso(ms as i64))).unwrap_or(Value::Null)
}

/// At most `count` items, evenly spread, always keeping the last.
fn sample<T: Clone>(items: &[T], count: usize) -> Vec<T> {
    if items.len() <= count {
        return items.to_vec();
    }
    let step = (items.len() - 1) as f64 / (count - 1) as f64;
    (0..count).map(|i| items[js_round(i as f64 * step) as usize].clone()).collect()
}

fn watchlist_view(stocks: &[Value]) -> Value {
    Value::Array(
        stocks
            .iter()
            .map(|s| {
                let d = &s["details"];
                let dividends = &d["dividends"];
                json!({
                    "symbol": s["symbol"],
                    "company": d["company"]["name"],
                    "industry": d["company"]["industry"],
                    "price": round(&s["price"], 4),
                    "currency": s["currency"],
                    "changeTodayPct": round(&s["dayChange"], 2),
                    "previousClose": round(&s["prevClose"], 4),
                    "priceKind": if s["price"].is_null() { "none yet" } else if s["isClose"] == true { "closing price" } else if s["delayed"] == true { "delayed" } else { "live" },
                    "updatedAt": iso_of(&s["updatedAt"]),
                    "bid": round(&d["bid"], 4), "ask": round(&d["ask"], 4),
                    "dayHigh": round(&d["dayHigh"], 4), "dayLow": round(&d["dayLow"], 4),
                    "high52": round(&d["high52"], 4), "low52": round(&d["low52"], 4),
                    "dividends": if dividends.is_object() { json!({ "past12Months": dividends["past12"], "next12Months": dividends["next12"], "nextDate": iso_of(&dividends["nextDate"]) }) } else { Value::Null },
                    "alert": s["alert"],
                    "error": s["error"],
                })
            })
            .collect(),
    )
}

fn portfolio_view(p: &Value) -> Value {
    if p["supported"] != true {
        return json!({ "error": "Positions need the Interactive Brokers connection." });
    }
    if p["loaded"] != true {
        return json!({ "error": "The account is still loading. Try again in a moment." });
    }
    let accounts: Vec<Value> = p["accounts"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|mut a| {
            if let Some(o) = a.as_object_mut() {
                o.remove("rates");
            }
            a
        })
        .collect();
    let positions: Vec<Value> = p["positions"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|x| {
            json!({
                "account": x["account"], "symbol": x["symbol"], "name": x["name"], "type": x["secType"], "currency": x["currency"],
                "quantity": x["quantity"], "averageCost": round(&x["avgCost"], 4), "price": round(&x["price"], 4), "marketValue": round(&x["marketValue"], 2),
                "unrealizedPnL": round(&x["pnl"], 2), "unrealizedPct": round(&x["pnlPct"], 2), "todayPnL": round(&x["dayPnL"], 2),
                "todayPnLInBaseCurrency": x["dayInBase"].as_bool().unwrap_or(false), "industry": x["industry"],
            })
        })
        .collect();
    json!({
        "demo": p["demo"], "accounts": accounts, "positions": positions,
        "totalsPerCurrency": p["totals"], "totalInBaseCurrency": p["baseTotal"], "allocation": p["allocation"],
    })
}

fn without(v: &Value, keys: &[&str]) -> Map<String, Value> {
    let mut o = v.as_object().cloned().unwrap_or_default();
    for k in keys {
        o.remove(*k);
    }
    o
}

fn day_ms(day: &str) -> i64 {
    chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").map(|d| d.and_hms_opt(12, 0, 0).unwrap().and_utc().timestamp_millis()).unwrap_or(0)
}

fn result_of(v: Value, ok: impl FnOnce(&Value) -> Value) -> Value {
    if v["ok"] == true {
        ok(&v)
    } else {
        json!({ "error": v["error"] })
    }
}

/// Runs one tool against the app's data. Results are plain JSON objects.
pub async fn run_tool(name: &str, input: &Value, manager: &Manager) -> Value {
    match name {
        "get_watchlist" => json!({ "stocks": watchlist_view(&manager.get_stocks()) }),
        "get_portfolio" => portfolio_view(&manager.get_portfolio()),
        "get_orders_and_trades" => {
            let p = manager.get_portfolio();
            let activity = &p["activity"];
            if activity["supported"] != true {
                return json!({ "error": "Orders and trades need the Interactive Brokers connection." });
            }
            let orders: Vec<Value> = activity["orders"].as_array().into_iter().flatten().map(|o| Value::Object(without(o, &["key"]))).collect();
            let trades: Vec<Value> = activity["trades"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|t| {
                    let mut o = Map::new();
                    o.insert("time".into(), iso_of(&t["time"]));
                    o.extend(without(t, &["key", "time"]));
                    Value::Object(o)
                })
                .collect();
            json!({ "openOrders": orders, "recentTrades": trades })
        }
        "get_account_history" => {
            let p = manager.get_portfolio();
            let history = &p["accountHistory"];
            let entries = history["entries"].as_array().cloned().unwrap_or_default();
            let days = match input["range"].as_str() {
                Some("1M") => Some(31),
                Some("6M") => Some(183),
                Some("1Y") => Some(366),
                _ => None,
            };
            let kept: Vec<Value> = match (days, entries.last()) {
                (Some(days), Some(last)) => {
                    let from = day_ms(last["day"].as_str().unwrap_or("")) - days * 86_400_000;
                    entries.iter().filter(|e| day_ms(e["day"].as_str().unwrap_or("")) >= from).cloned().collect()
                }
                _ => entries,
            };
            json!({ "currency": history["currency"], "days": sample(&kept, 90).iter().map(|e| json!({ "day": e["day"], "value": round(&e["value"], 2) })).collect::<Vec<_>>() })
        }
        "get_price_history" => {
            let (symbol, range) = (input["symbol"].as_str().unwrap_or(""), input["range"].as_str().unwrap_or(""));
            let result = manager.get_history(symbol, range).await;
            if result["ok"] != true {
                return json!({ "error": result["error"] });
            }
            let bars: Vec<&Value> = result["bars"].as_array().into_iter().flatten().filter(|b| b["c"].as_f64().is_some_and(f64::is_finite)).collect();
            let (Some(first), Some(last)) = (bars.first(), bars.last()) else { return json!({ "error": "No prices for that range." }) };
            let (f, l) = (first["c"].as_f64().unwrap(), last["c"].as_f64().unwrap());
            let high = bars.iter().map(|b| b["h"].as_f64().unwrap_or(b["c"].as_f64().unwrap())).fold(f64::MIN, f64::max);
            let low = bars.iter().map(|b| b["l"].as_f64().unwrap_or(b["c"].as_f64().unwrap())).fold(f64::MAX, f64::min);
            json!({
                "symbol": symbol, "range": range, "currency": result["currency"],
                "from": iso_of(&first["t"]), "to": iso_of(&last["t"]), "first": round(&json!(f), 4), "last": round(&json!(l), 4),
                "changePct": round(&json!((l - f) / f * 100.0), 2),
                "high": round(&json!(high), 4), "low": round(&json!(low), 4),
                "closes": sample(&bars, 40).iter().map(|b| json!([iso_of(&b["t"]), round(&b["c"], 4)])).collect::<Vec<_>>(),
            })
        }
        "search_symbols" => result_of(manager.search_symbols(&input["query"]).await, |r| json!({ "results": r["results"] })),
        "scan_market" => result_of(manager.scan_market(input["list"].as_str().unwrap_or(""), input["market"].as_str().unwrap_or("")).await, |r| {
            json!({ "scannedAt": iso_of(&r["at"]), "results": r["results"] })
        }),
        "propose_order" => {
            let order = json!({
                "symbol": input["symbol"], "side": input["side"], "quantity": input["quantity"], "limitPrice": input["limit_price"],
                "tif": input["time_in_force"], "reason": input["reason"],
            });
            let result = manager.propose_order("assistant", "Claude", &order).await;
            if result["ok"] != true {
                return json!({ "error": result["error"], "failedChecks": result.get("problems").cloned().unwrap_or(json!([])) });
            }
            let p = &result["proposal"];
            json!({
                "proposalId": p["id"],
                "status": "Waiting for the user. Nothing has been sent; the user must review the ticket and click Send.",
                "order": { "symbol": p["symbol"], "side": p["side"], "quantity": p["quantity"], "limitPrice": p["limitPrice"], "timeInForce": p["tif"], "currency": p["currency"], "value": round(&p["value"], 2) },
                "expiresInMinutes": 15,
            })
        }
        "get_order_proposals" => {
            let t = manager.get_trading();
            let proposals: Vec<Value> = t["proposals"]
                .as_array()
                .into_iter()
                .flatten()
                .take(15)
                .map(|p| {
                    json!({
                        "id": p["id"], "symbol": p["symbol"], "side": p["side"], "quantity": p["quantity"], "limitPrice": p["limitPrice"], "timeInForce": p["tif"],
                        "status": p["status"], "filled": p["filled"], "averageFillPrice": p["avgPrice"], "proposedAt": iso_of(&p["createdAt"]), "proposedBy": p["source"]["name"],
                        "lastNote": p["history"].as_array().and_then(|h| h.last()).map(|h| h["note"].clone()).unwrap_or(Value::Null),
                    })
                })
                .collect();
            json!({ "account": t["account"], "limits": t["limits"], "sentTodayInBaseCurrency": round(&t["sentToday"], 2), "proposals": proposals })
        }
        _ => json!({ "error": format!("Unknown tool {name}.") }),
    }
}

/// Words for the window while a tool runs.
pub fn tool_label(name: &str) -> &'static str {
    match name {
        "get_watchlist" => "Reading your watchlist",
        "get_portfolio" => "Reading your portfolio",
        "get_orders_and_trades" => "Reading orders and trades",
        "get_account_history" => "Reading account history",
        "get_price_history" => "Loading price history",
        "search_symbols" => "Searching IBKR",
        "scan_market" => "Scanning the market",
        "propose_order" => "Preparing an order ticket",
        "get_order_proposals" => "Checking order tickets",
        _ => "Looking something up",
    }
}

/// What the window hears while a question is answered.
#[derive(Clone, Debug, PartialEq)]
pub enum AskEvent {
    /// A model call starts.
    Turn,
    Text(String),
    Tool { name: String, label: String },
    /// The turn's text so far should be dropped; it is being re-sent.
    Retry,
    Proposal(String),
    Done { stopped: bool },
    Error(String),
}

impl AskEvent {
    pub fn to_json(&self) -> Value {
        match self {
            AskEvent::Turn => json!({ "type": "turn" }),
            AskEvent::Text(delta) => json!({ "type": "text", "delta": delta }),
            AskEvent::Tool { name, label } => json!({ "type": "tool", "name": name, "label": label }),
            AskEvent::Retry => json!({ "type": "retry" }),
            AskEvent::Proposal(id) => json!({ "type": "proposal", "id": id }),
            AskEvent::Done { stopped: true } => json!({ "type": "done", "stopped": true }),
            AskEvent::Done { stopped: false } => json!({ "type": "done" }),
            AskEvent::Error(message) => json!({ "type": "error", "message": message }),
        }
    }
}

enum Failure {
    Stopped,
    Message(String),
}

/// One conversation. `messages` is only ever appended to; a question that
/// fails or is stopped is rolled back whole, so the next request starts from
/// the last complete exchange.
pub struct Assistant {
    client: Client,
    manager: Arc<Manager>,
    model: Mutex<String>,
    today: Box<dyn Fn() -> String + Send + Sync>,
    messages: Mutex<Vec<BetaMessageParam>>,
    busy: AtomicBool,
    stopped: AtomicBool,
    stop_signal: Notify,
}

impl Assistant {
    pub fn new(client: Client, manager: Arc<Manager>, model: Option<&str>) -> Self {
        Assistant {
            client,
            manager,
            model: Mutex::new(model.unwrap_or(DEFAULT_MODEL).to_string()),
            today: Box::new(|| chrono::Local::now().format("%a %b %d %Y").to_string()),
            messages: Mutex::new(Vec::new()),
            busy: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            stop_signal: Notify::new(),
        }
    }

    pub fn set_model(&self, model: &str) {
        *self.model.lock().unwrap() = model.to_string();
    }

    pub fn busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    pub fn reset(&self) {
        self.stop();
        self.messages.lock().unwrap().clear();
    }

    pub fn stop(&self) {
        if self.busy() {
            self.stopped.store(true, Ordering::SeqCst);
            self.stop_signal.notify_waiters();
        }
    }

    fn request(&self) -> MessageCreateParams {
        let model = self.model.lock().unwrap().clone();
        // The instructions and tools never change; the date changes once a day.
        let system = vec![BetaTextBlockParam::new(SYSTEM), BetaTextBlockParam::new(format!("Today is {}.", (self.today)()))];
        let params = MessageCreateParams::new(model.as_str(), self.messages.lock().unwrap().clone(), 16000)
            .system(system)
            .tools(api_tools())
            .cache_control(BetaCacheControlEphemeral::new())
            .output_config(BetaOutputConfig::new().effort(BetaEffortLevel::Medium));
        with_fallbacks(params, &model)
    }

    /// Answers one question, calling `on_event` as it goes and finally with Done or Error.
    pub async fn ask(&self, question: &str, on_event: &(dyn Fn(AskEvent) + Send + Sync)) {
        let text = question.trim();
        if text.is_empty() {
            return;
        }
        if self.busy.swap(true, Ordering::SeqCst) {
            return on_event(AskEvent::Error("Wait for the current answer to finish.".into()));
        }
        self.stopped.store(false, Ordering::SeqCst);
        let start = {
            let mut m = self.messages.lock().unwrap();
            m.push(BetaMessageParam::user(text));
            m.len() - 1
        };
        let result = self.run(on_event).await;
        if result.is_err() {
            self.messages.lock().unwrap().truncate(start);
        }
        self.busy.store(false, Ordering::SeqCst);
        on_event(match result {
            Ok(()) => AskEvent::Done { stopped: false },
            Err(Failure::Stopped) => AskEvent::Done { stopped: true },
            Err(Failure::Message(m)) => AskEvent::Error(m),
        });
    }

    fn check_stop(&self) -> Result<(), Failure> {
        if self.stopped.load(Ordering::SeqCst) {
            Err(Failure::Stopped)
        } else {
            Ok(())
        }
    }

    async fn run(&self, on_event: &(dyn Fn(AskEvent) + Send + Sync)) -> Result<(), Failure> {
        let mut retries = 0;
        let mut turn = 0;
        while turn < MAX_TURNS {
            self.check_stop()?;
            on_event(AskEvent::Turn);
            let stopped = self.stop_signal.notified();
            tokio::pin!(stopped);
            let streamed = async {
                let mut stream = self.client.beta().messages().create_stream(self.request()).accumulate().await.map_err(|e| (true, describe_error(&e)))?;
                loop {
                    match stream.try_next().await {
                        Ok(Some(event)) => {
                            if let Some(delta) = event.text_delta() {
                                on_event(AskEvent::Text(delta.to_string()));
                            }
                        }
                        Ok(None) => break,
                        // An error event from the API is final; a stream that broke off gets re-sent.
                        Err(e @ anthropic::StreamError::Event(_)) => return Err((true, describe_stream_error(&e))),
                        Err(e) => return Err((false, describe_stream_error(&e))),
                    }
                }
                stream.final_message().await.map_err(|e| (false, describe_stream_error(&e)))
            };
            let result = tokio::select! {
                _ = &mut stopped => return Err(Failure::Stopped),
                r = streamed => r,
            };
            let mut message = match result {
                Ok(m) => {
                    retries = 0;
                    m
                }
                Err((final_error, text)) => {
                    self.check_stop()?;
                    if final_error || retries >= MAX_RETRIES {
                        return Err(Failure::Message(text));
                    }
                    retries += 1;
                    on_event(AskEvent::Retry);
                    continue;
                }
            };
            turn += 1;
            if message.stop_reason == Some(BetaStopReason::Refusal) {
                return Err(Failure::Message("Claude declined to answer this. Try asking another way.".into()));
            }
            let uses: Vec<BetaToolUseBlock> = message.tool_uses().cloned().collect();
            if message.stop_reason == Some(BetaStopReason::MaxTokens) && !uses.is_empty() {
                return Err(Failure::Message("The answer got too long. Try a narrower question.".into()));
            }
            let stop_reason = message.stop_reason.clone();
            keep_blocks(&mut message);
            self.messages.lock().unwrap().push(message.into());
            if stop_reason == Some(BetaStopReason::PauseTurn) {
                continue;
            }
            if stop_reason != Some(BetaStopReason::ToolUse) || uses.is_empty() {
                return Ok(());
            }
            let results = futures::future::join_all(uses.iter().map(|call| self.call_tool(call, on_event))).await;
            self.check_stop()?;
            // All results go back in one message, so Claude keeps making parallel calls.
            self.messages.lock().unwrap().push(BetaMessageParam::user(results));
        }
        Err(Failure::Message("Claude needed too many steps for this question. Try a narrower one.".into()))
    }

    async fn call_tool(&self, call: &BetaToolUseBlock, on_event: &(dyn Fn(AskEvent) + Send + Sync)) -> BetaToolResultBlockParam {
        on_event(AskEvent::Tool { name: call.name.clone(), label: tool_label(&call.name).into() });
        let input: Value = call.parse_input().unwrap_or(Value::Null);
        if let Some(problem) = check_input(&call.name, &input) {
            return call.error_result(problem);
        }
        let result = run_tool(&call.name, &input, &self.manager).await;
        if call.name == "propose_order" {
            if let Some(id) = result["proposalId"].as_str() {
                on_event(AskEvent::Proposal(id.to_string()));
            }
        }
        let text = result.to_string();
        if result.get("error").is_some_and(|e| !e.is_null()) {
            call.error_result(text)
        } else {
            call.result(text)
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::feed::demo::DemoFeed;
    use crate::storage::Storage;
    use anthropic::transport::mock::MockHttpClient;
    use anthropic::types::beta::messages::BetaMessage;

    pub fn demo_manager() -> Arc<Manager> {
        let storage = Arc::new(Storage::memory(json!({})));
        Manager::new(true, storage, Box::new(|tx, symbols, _| DemoFeed::new(tx, symbols) as Arc<dyn crate::feed::Feed>))
    }

    fn tool_reply(id: &str, name: &str, input: Value) -> BetaMessage {
        serde_json::from_value(json!({
            "id": "msg_1", "type": "message", "role": "assistant", "model": "claude-opus-5-5",
            "content": [{ "type": "text", "text": "Let me look." }, { "type": "tool_use", "id": id, "name": name, "input": input }],
            "stop_reason": "tool_use", "stop_sequence": null,
            "usage": { "input_tokens": 10, "output_tokens": 5 },
        }))
        .unwrap()
    }

    fn collect() -> (Arc<Mutex<Vec<AskEvent>>>, impl Fn(AskEvent) + Send + Sync) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let e = events.clone();
        (events, move |ev| e.lock().unwrap().push(ev))
    }

    #[test]
    fn inputs_are_checked_before_anything_runs() {
        assert_eq!(check_input("get_watchlist", &json!({})), None);
        assert_eq!(check_input("send_order", &json!({})).unwrap(), "Unknown tool send_order.");
        assert_eq!(check_input("get_price_history", &json!({ "symbol": "AAPL" })).unwrap(), "Missing range.");
        assert_eq!(check_input("get_price_history", &json!({ "symbol": "AAPL", "range": "2D" })).unwrap(), "range must be one of 1D, 1W, 1M, 6M, 1Y, 5Y.");
        let order = json!({ "symbol": "AAPL", "side": "buy", "quantity": 1.5, "limit_price": 100, "time_in_force": "DAY", "reason": "x" });
        assert_eq!(check_input("propose_order", &order).unwrap(), "quantity must be a whole number.");
        assert_eq!(check_input("get_watchlist", &json!({ "x": 1 })).unwrap(), "Unknown field x.");
        // Claude can only propose: no tool sends, confirms or cancels.
        let names: Vec<&str> = tools().iter().map(|t| t.0).collect();
        assert!(names.iter().all(|n| !n.contains("send") && !n.contains("confirm") && !n.contains("cancel")));
    }

    #[tokio::test]
    async fn one_tool_call_request_shape_events_and_history() {
        let api = MockHttpClient::new();
        api.push_message_stream(tool_reply("tu_1", "get_watchlist", json!({})));
        api.push_message_stream(BetaMessage::mock("AAPL is up."));
        let assistant = Assistant::new(api.client(), demo_manager(), None);
        let (events, on_event) = collect();
        assistant.ask("How is AAPL?", &on_event).await;
        let events = events.lock().unwrap().clone();
        assert_eq!(events.first(), Some(&AskEvent::Turn));
        assert!(events.contains(&AskEvent::Tool { name: "get_watchlist".into(), label: "Reading your watchlist".into() }));
        assert_eq!(events.last(), Some(&AskEvent::Done { stopped: false }));
        let requests = api.requests();
        assert_eq!(requests.len(), 2);
        let first = requests[0].json();
        assert_eq!(first["model"], "claude-opus-5-5");
        assert_eq!(first["stream"], true);
        assert_eq!(first["fallbacks"], "default");
        assert_eq!(first["cache_control"]["type"], "ephemeral");
        assert_eq!(first["output_config"]["effort"], "medium");
        assert_eq!(first["tools"][0]["eager_input_streaming"], true);
        assert!(requests[0].header("anthropic-beta").unwrap().contains("server-side-fallback-2026-07-01"));
        let second = requests[1].json();
        let result = &second["messages"][2]["content"][0];
        assert_eq!(result["type"], "tool_result");
        assert!(result["content"].to_string().contains("AAPL"));
        assert_eq!(assistant.messages.lock().unwrap().len(), 4);
    }

    #[tokio::test]
    async fn api_errors_roll_back_and_refusals_end_the_question() {
        let api = MockHttpClient::new();
        api.push_api_error(401, anthropic::ErrorType::Authentication, "invalid x-api-key");
        let assistant = Assistant::new(api.client(), demo_manager(), Some("claude-haiku-5-5"));
        let (events, on_event) = collect();
        assistant.ask("Hi", &on_event).await;
        assert_eq!(events.lock().unwrap().last(), Some(&AskEvent::Error("Anthropic didn't accept the API key. Check it in Settings.".into())));
        assert!(assistant.messages.lock().unwrap().is_empty());
        assert!(api.requests()[0].json().get("fallbacks").is_none());

        let mut refused = BetaMessage::mock("");
        refused.stop_reason = Some(BetaStopReason::Refusal);
        api.push_message_stream(refused);
        let (events, on_event) = collect();
        assistant.ask("Hi", &on_event).await;
        assert_eq!(events.lock().unwrap().last(), Some(&AskEvent::Error("Claude declined to answer this. Try asking another way.".into())));
        assert!(assistant.messages.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn propose_order_goes_to_the_proposal_book_as_claude() {
        let m = demo_manager();
        m.set_trading_limits(&json!({ "enabled": true }));
        m.start();
        tokio::time::sleep(std::time::Duration::from_millis(2000)).await;
        let price = m.get_stocks().iter().find(|s| s["symbol"] == "AAPL").and_then(|s| s["price"].as_f64()).unwrap();
        let input = json!({ "symbol": "AAPL", "side": "buy", "quantity": 1, "limit_price": (price * 100.0).round() / 100.0, "time_in_force": "DAY", "reason": "Asked to buy one." });
        let r = run_tool("propose_order", &input, &m).await;
        assert!(r["proposalId"].is_string(), "{r}");
        let t = m.get_trading();
        assert_eq!(t["proposals"][0]["source"], json!({ "kind": "assistant", "name": "Claude" }));
        assert_eq!(t["proposals"][0]["status"], "proposed");
        m.stop();
    }
}
