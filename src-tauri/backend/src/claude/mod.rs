//! Claude for the app: the assistant, the Options Scout's ranking and the
//! DayTrader's decisions, on the official Anthropic SDK. Nothing here can
//! send an order; Claude can only propose one.

pub mod assistant;
pub mod host;
pub mod scout;

use anthropic::types::beta::messages::{
    BetaContentBlock, BetaEffortLevel, BetaFallbacksParam, BetaJsonOutputFormat, BetaMessage, BetaMessageParam, BetaOutputConfig, BetaStopReason,
    MessageCreateParams,
};
use anthropic::{ApiErrorKind, CallError, Client, StreamError};
use serde_json::{json, Value};

pub const MODELS: [(&str, &str); 3] = [("claude-opus-5-5", "Claude Opus 5.5"), ("claude-sonnet-5-5", "Claude Sonnet 5.5"), ("claude-haiku-5-5", "Claude Haiku 5.5")];
pub const DEFAULT_MODEL: &str = "claude-opus-5-5";

pub fn models_json() -> Value {
    Value::Array(MODELS.iter().map(|(id, label)| json!({ "id": id, "label": label })).collect())
}

pub fn is_model(id: &str) -> bool {
    MODELS.iter().any(|(m, _)| *m == id)
}

/// Opus 5.5 and Sonnet 5.5 can hand a declined request to a fallback model.
pub fn with_fallbacks(params: MessageCreateParams, model: &str) -> MessageCreateParams {
    if model == "claude-opus-5-5" || model == "claude-sonnet-5-5" {
        params.add_beta("server-side-fallback-2026-07-01").fallbacks(BetaFallbacksParam::Default)
    } else {
        params
    }
}

pub fn client(key: &str) -> Result<Client, String> {
    Client::new(key).map_err(|e| format!("The API key can't be used: {e}"))
}

fn describe_kind(kind: ApiErrorKind, message: Option<&str>) -> String {
    match kind {
        ApiErrorKind::Authentication => "Anthropic didn't accept the API key. Check it in Settings.".into(),
        ApiErrorKind::PermissionDenied => "This API key isn't allowed to use that model.".into(),
        ApiErrorKind::NotFound => "That model isn't available to this API key. Choose another in Settings.".into(),
        ApiErrorKind::RateLimit => "Too many requests right now. Wait a moment and try again.".into(),
        ApiErrorKind::PaymentRequired => "The Anthropic account has no credits left.".into(),
        ApiErrorKind::BadRequest => {
            let message = message.unwrap_or("");
            // The API has no error code for an empty credit balance.
            if message.to_lowercase().contains("credit balance") {
                "The Anthropic account has no credits left.".into()
            } else {
                format!("Anthropic rejected the request: {message}")
            }
        }
        _ => "Anthropic had a problem. Try again in a moment.".into(),
    }
}

/// A user-facing sentence for an error from the API or the network.
pub fn describe_error(error: &CallError) -> String {
    match error {
        CallError::Api(e) => describe_kind(e.kind(), e.message()),
        CallError::Timeout(_) | CallError::Connection(_) => "Can't reach Anthropic. Check the internet connection.".into(),
        other => other.to_string(),
    }
}

pub fn describe_stream_error(error: &StreamError) -> String {
    match error {
        StreamError::Event(e) => describe_kind(e.kind(), e.message()),
        StreamError::Timeout(_) | StreamError::Connection(_) => "Can't reach Anthropic. Check the internet connection.".into(),
        other => other.to_string(),
    }
}

/// The blocks to keep from a reply: what the model that answered wrote,
/// plus the fallback markers, without empty text blocks.
pub fn keep_blocks(message: &mut BetaMessage) {
    // Thinking and tool calls before a fallback block came from the model that refused.
    if let Some(last) = message.content.iter().rposition(|b| b.kind() == "fallback") {
        let mut i = 0;
        message.content.retain(|b| {
            let keep = i >= last || matches!(b, BetaContentBlock::Text(_)) || b.kind() == "fallback";
            i += 1;
            keep
        });
    }
    message.content.retain(|b| !matches!(b, BetaContentBlock::Text(t) if t.text.is_empty()));
}

/// The text of the answering model's reply.
pub fn reply_text(message: &BetaMessage) -> String {
    let start = message.content.iter().rposition(|b| b.kind() == "fallback").map(|i| i + 1).unwrap_or(0);
    message.content[start..]
        .iter()
        .filter_map(|b| match b {
            BetaContentBlock::Text(t) => Some(t.text.as_str()),
            _ => None,
        })
        .collect()
}

/// One request whose answer must follow `schema`. None when Claude declined.
pub async fn ask_json(client: &Client, model: &str, system: &str, user: String, schema: Value, effort: BetaEffortLevel, max_tokens: i64) -> Result<Option<Value>, String> {
    let params = MessageCreateParams::new(model, [BetaMessageParam::user(user)], max_tokens)
        .system(system)
        .output_config(BetaOutputConfig::new().effort(effort).format(BetaJsonOutputFormat::new(schema)));
    let message = client.beta().messages().create(with_fallbacks(params, model)).await.map_err(|e| describe_error(&e))?;
    if message.stop_reason == Some(BetaStopReason::Refusal) {
        return Ok(None);
    }
    serde_json::from_str(&reply_text(&message)).map(Some).map_err(|_| "Claude's answer couldn't be read.".to_string())
}
