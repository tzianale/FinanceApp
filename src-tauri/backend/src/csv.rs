//! CSV files for the Portfolio page's export buttons. Plain RFC 4180: comma
//! separated, CRLF line ends, quotes doubled. Numbers are written unformatted
//! so spreadsheets read them as numbers.

use crate::util::{iso, js_num, round_to};
use serde_json::Value;

fn cell(value: &Value) -> String {
    let text = match value {
        Value::Null => return String::new(),
        Value::Number(n) => return n.as_f64().filter(|v| v.is_finite()).map(|v| js_num(round_to(v, 6))).unwrap_or_default(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    };
    // A leading =, +, - or @ makes spreadsheets run the cell as a formula.
    let text = if text.starts_with(['=', '+', '-', '@', '\t', '\r']) { format!("'{text}") } else { text };
    if text.contains(['"', ',', '\r', '\n']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

type Column = (&'static str, fn(&Value) -> Value);

pub fn to_csv(rows: &[Value], columns: &[Column]) -> String {
    let mut lines = vec![columns.iter().map(|(name, _)| cell(&Value::String(name.to_string()))).collect::<Vec<_>>().join(",")];
    for row in rows {
        lines.push(columns.iter().map(|(_, get)| cell(&get(row))).collect::<Vec<_>>().join(","));
    }
    lines.join("\r\n") + "\r\n"
}

fn side(r: &Value) -> Value {
    Value::String(if r["side"] == "sell" { "Sell" } else { "Buy" }.into())
}

const POSITIONS: &[Column] = &[
    ("Account", |r| r["account"].clone()),
    ("Symbol", |r| r["symbol"].clone()),
    ("Name", |r| r["name"].clone()),
    ("Type", |r| r["secType"].clone()),
    ("Currency", |r| r["currency"].clone()),
    ("Quantity", |r| r["quantity"].clone()),
    ("Average cost", |r| r["avgCost"].clone()),
    ("Price", |r| r["price"].clone()),
    ("Market value", |r| r["marketValue"].clone()),
    ("Unrealized P/L", |r| r["pnl"].clone()),
    ("Unrealized P/L %", |r| r["pnlPct"].clone()),
    ("Today P/L", |r| r["dayPnL"].clone()),
    ("Industry", |r| r["industry"].clone()),
];

const TRADES: &[Column] = &[
    ("Time (UTC)", |r| Value::String(r["time"].as_f64().map(|t| iso(t as i64)).unwrap_or_default())),
    ("Account", |r| r["account"].clone()),
    ("Symbol", |r| r["symbol"].clone()),
    ("Type", |r| r["secType"].clone()),
    ("Side", side),
    ("Quantity", |r| r["shares"].clone()),
    ("Price", |r| r["price"].clone()),
    ("Currency", |r| r["currency"].clone()),
    ("Commission", |r| r["commission"].clone()),
    ("Commission currency", |r| r["commissionCurrency"].clone()),
    ("Realized P/L", |r| r["realizedPnL"].clone()),
];

const ORDERS: &[Column] = &[
    ("Account", |r| r["account"].clone()),
    ("Symbol", |r| r["symbol"].clone()),
    ("Type", |r| r["secType"].clone()),
    ("Side", side),
    ("Quantity", |r| r["quantity"].clone()),
    ("Filled", |r| r["filled"].clone()),
    ("Order", |r| r["orderText"].clone()),
    ("Limit", |r| r["limit"].clone()),
    ("Stop", |r| r["stop"].clone()),
    ("Valid", |r| r["tif"].clone()),
    ("Status", |r| r["statusText"].clone()),
    ("Currency", |r| r["currency"].clone()),
];

/// The file name and text for an export of the portfolio (as getPortfolio
/// returns it); None for an unknown kind or nothing to export.
pub fn export_csv(kind: &str, portfolio: &Value, now_ms: i64) -> Option<(String, String)> {
    let (rows, columns) = match kind {
        "positions" => (&portfolio["positions"], POSITIONS),
        "trades" => (&portfolio["activity"]["trades"], TRADES),
        "orders" => (&portfolio["activity"]["orders"], ORDERS),
        _ => return None,
    };
    let rows = rows.as_array().filter(|r| !r.is_empty())?;
    let day = &iso(now_ms)[..10];
    Some((format!("firn-{kind}-{day}.csv"), to_csv(rows, columns)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn writes_rfc4180_without_formulas() {
        let p = json!({ "positions": [
            { "account": "DU1", "symbol": "AAPL", "name": "Apple, Inc \"A\"", "secType": "STK", "currency": "USD", "quantity": 10,
              "avgCost": 100.1234567, "price": null, "marketValue": null, "pnl": null, "pnlPct": null, "dayPnL": -5, "industry": "=cmd" }
        ], "activity": { "trades": [], "orders": [] } });
        let (name, text) = export_csv("positions", &p, 0).unwrap();
        assert_eq!(name, "firn-positions-1970-01-01.csv");
        let lines: Vec<&str> = text.split("\r\n").collect();
        assert_eq!(lines[0], "Account,Symbol,Name,Type,Currency,Quantity,Average cost,Price,Market value,Unrealized P/L,Unrealized P/L %,Today P/L,Industry");
        assert_eq!(lines[1], "DU1,AAPL,\"Apple, Inc \"\"A\"\"\",STK,USD,10,100.123457,,,,,-5,'=cmd");
        assert!(text.ends_with("\r\n"));
        assert_eq!(export_csv("trades", &p, 0), None);
        assert_eq!(export_csv("bogus", &p, 0), None);
    }
}
