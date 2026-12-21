//! Claude's part of the Options Scout: compare the app's candidates and
//! explain them. Claude gets the numbers and must answer in a fixed shape
//! that refers to candidates by id; it can't add trades or change figures.

use super::ask_json;
use anthropic::types::beta::messages::BetaEffortLevel;
use anthropic::Client;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const SYSTEM: &str = "You help a private investor choose between option trades in a desktop app connected to an Interactive Brokers paper account.

The app has already built and priced the candidates from the live option chain. Every number you get (cost, maximum loss and gain, breakeven, probability of profit, spreads, open interest) was calculated by the app; use them as given and don't invent others.

Judge the candidates against the user's view, time frame and risk budget. Weigh: probability of profit against reward, how far the stock must move to break even compared with its expected move, liquidity (wide spreads and low open interest cost money), time decay, and whether options look expensive or cheap (implied against historical volatility). Prefer defined, modest risk.

Write plainly for someone who knows stocks but may be new to options. Keep each explanation to two or three sentences. Rank every candidate. Mark one \"best\" at most; mark a candidate \"avoid\" if it doesn't fit the view or budget well. This isn't financial advice, and the summary should not promise outcomes.";

/// Answers in this shape; ids are limited to the candidates given.
fn schema_for(ids: &[String]) -> Value {
    json!({
        "type": "object",
        "properties": {
            "summary": { "type": "string", "description": "Two to four sentences: what fits this view best and why, and the main risk." },
            "picks": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "enum": ids },
                        "verdict": { "type": "string", "enum": ["best", "good", "okay", "avoid"] },
                        "why": { "type": "string" },
                        "risk": { "type": "string", "description": "The main way this trade loses money." },
                    },
                    "required": ["id", "verdict", "why", "risk"],
                    "additionalProperties": false,
                },
            },
        },
        "required": ["summary", "picks"],
        "additionalProperties": false,
    })
}

fn num_text(v: &Value) -> String {
    match v {
        Value::Number(n) => crate::util::js_num(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// What Claude sees about each candidate: the app's figures, nothing more.
fn describe(c: &Value) -> Value {
    let legs: Vec<String> = c["legs"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|l| {
            format!(
                "{} {} {} (bid {}, ask {})",
                num_text(&l["action"]),
                num_text(&l["strike"]),
                if l["right"] == "C" { "call" } else { "put" },
                num_text(&l["bid"]),
                num_text(&l["ask"])
            )
        })
        .collect();
    let mut o = Map::new();
    o.insert("id".into(), c["id"].clone());
    o.insert("strategy".into(), c["label"].clone());
    o.insert("expiry".into(), c["expiry"].clone());
    o.insert("daysToExpiry".into(), c["days"].clone());
    o.insert("legs".into(), json!(legs));
    o.insert("contracts".into(), c["contracts"].clone());
    o.insert("pricePerShare".into(), json!(format!("{} {}", num_text(&c["kind"]), num_text(&c["net"]))));
    o.insert("totalCost".into(), c["total"]["cost"].clone());
    o.insert(
        "maxLoss".into(),
        if c["strategy"] == "covered_call" { json!("none beyond the shares already held; gains above the strike are given up") } else { c["total"]["maxLoss"].clone() },
    );
    o.insert("maxGain".into(), if c["total"]["maxGain"].is_null() { json!("unlimited") } else { c["total"]["maxGain"].clone() });
    o.insert("breakeven".into(), c["breakeven"].clone());
    o.insert("probabilityOfProfit".into(), c["pop"].clone());
    o.insert("worstBidAskSpreadPct".into(), c["worstSpreadPct"].clone());
    o.insert("lowestOpenInterest".into(), c["minOpenInterest"].clone());
    if let (Some(cash), Some(n)) = (c["cashNeeded"].as_f64().filter(|v| *v != 0.0), c["contracts"].as_f64()) {
        o.insert("cashToSetAside".into(), json!(cash * n));
    }
    Value::Object(o)
}

/// Claude's comparison of a scout result: `{ summary, picks }`.
pub async fn rank_candidates(client: &Client, model: &str, scout: &Value) -> Result<Value, String> {
    let ids: Vec<String> = scout["candidates"].as_array().into_iter().flatten().filter_map(|c| c["id"].as_str().map(String::from)).collect();
    let candidates: Vec<Value> = scout["candidates"].as_array().into_iter().flatten().map(describe).collect();
    let user = serde_json::to_string_pretty(&json!({ "request": scout["request"], "market": scout["context"], "candidates": candidates })).unwrap();
    let answer = ask_json(client, model, SYSTEM, user, schema_for(&ids), BetaEffortLevel::Medium, 8000).await?.ok_or("Claude declined to rank these trades.")?;
    let (Some(summary), Some(picks)) = (answer["summary"].as_str(), answer["picks"].as_array()) else {
        return Err("Claude's answer couldn't be read. Try again.".into());
    };
    // Keep only picks for real candidates, in Claude's order, once each.
    let mut seen = HashSet::new();
    let picks: Vec<Value> = picks.iter().filter(|p| p["id"].as_str().is_some_and(|id| ids.iter().any(|x| x == id) && seen.insert(id.to_string()))).cloned().collect();
    Ok(json!({ "summary": summary, "picks": picks }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use anthropic::transport::mock::MockHttpClient;
    use anthropic::types::beta::messages::{BetaMessage, BetaStopReason};

    #[tokio::test]
    async fn only_real_candidates_once_each_refusals_and_unreadable_answers_are_errors() {
        let scout = json!({ "request": { "view": "up" }, "context": {}, "candidates": [
            { "id": "a", "label": "Long call", "strategy": "long_call", "legs": [{ "action": "buy", "strike": 100, "right": "C", "bid": 1, "ask": 1.1 }], "kind": "debit", "net": 1.05, "total": { "cost": 105, "maxLoss": 105, "maxGain": null } },
            { "id": "b", "label": "Bull call spread", "strategy": "bull_call", "legs": [], "kind": "debit", "net": 0.5, "total": { "cost": 50, "maxLoss": 50, "maxGain": 50 } },
        ]});
        let api = MockHttpClient::new();
        let answer = json!({ "summary": "B fits.", "picks": [
            { "id": "b", "verdict": "best", "why": "x", "risk": "y" }, { "id": "zz", "verdict": "good", "why": "x", "risk": "y" },
            { "id": "b", "verdict": "good", "why": "x", "risk": "y" }, { "id": "a", "verdict": "okay", "why": "x", "risk": "y" },
        ]});
        api.push_message(BetaMessage::mock(answer.to_string()));
        let r = rank_candidates(&api.client(), "claude-opus-5-5", &scout).await.unwrap();
        assert_eq!(r["picks"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect::<Vec<_>>(), ["b", "a"]);
        let request = api.last_request().json();
        assert_eq!(request["output_config"]["format"]["schema"]["properties"]["picks"]["items"]["properties"]["id"]["enum"], json!(["a", "b"]));
        assert_eq!(request["output_config"]["effort"], "medium");
        assert_eq!(request["max_tokens"], 8000);
        assert!(request["messages"][0]["content"].as_str().unwrap().contains("\"maxGain\": \"unlimited\""));

        let mut refused = BetaMessage::mock("");
        refused.stop_reason = Some(BetaStopReason::Refusal);
        api.push_message(refused);
        assert_eq!(rank_candidates(&api.client(), "claude-opus-5-5", &scout).await.unwrap_err(), "Claude declined to rank these trades.");
        api.push_message(BetaMessage::mock("not json"));
        assert_eq!(rank_candidates(&api.client(), "claude-opus-5-5", &scout).await.unwrap_err(), "Claude's answer couldn't be read.");
    }
}
