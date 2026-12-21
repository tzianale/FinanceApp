//! Portfolio maths. IBKR reports avgCost per share for stocks but per
//! contract (already multiplied) for options and futures, so cost is
//! avgCost × quantity while market value is price × quantity × multiplier.
//! dailyPnL and pnlValue come from IBKR's per-position P&L, in one currency
//! that IBKR doesn't name: the position's own or the account's base currency.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// An account's balances and today's P&L, as the feed reports them.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub currency: Option<String>,
    #[serde(rename = "netLiquidation")]
    pub net_liquidation: Option<f64>,
    pub cash: Option<f64>,
    #[serde(rename = "cashByCurrency", skip_serializing_if = "Option::is_none")]
    pub cash_by_currency: Option<BTreeMap<String, f64>>,
    /// currency -> value of one unit in the base currency
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rates: Option<BTreeMap<String, f64>>,
    #[serde(rename = "buyingPower")]
    pub buying_power: Option<f64>,
    #[serde(rename = "availableFunds")]
    pub available_funds: Option<f64>,
    #[serde(rename = "grossPositionValue")]
    pub gross_position_value: Option<f64>,
    #[serde(rename = "excessLiquidity")]
    pub excess_liquidity: Option<f64>,
    #[serde(rename = "dailyPnL")]
    pub daily_pnl: Option<f64>,
    #[serde(rename = "unrealizedPnL")]
    pub unrealized_pnl: Option<f64>,
    #[serde(rename = "realizedPnL")]
    pub realized_pnl: Option<f64>,
}

impl Account {
    pub fn rate(&self, currency: &str) -> Option<f64> {
        self.rates.as_ref()?.get(currency).copied()
    }
}

/// A position as the feed knows it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawPosition {
    pub key: String,
    pub account: String,
    pub con_id: Option<i64>,
    pub symbol: String,
    pub sec_type: String,
    pub currency: String,
    pub quantity: f64,
    pub avg_cost: f64,
    pub multiplier: f64,
    pub price: Option<f64>,
    pub delayed: bool,
    #[serde(rename = "dailyPnL")]
    pub daily_pnl: Option<f64>,
    pub pnl_value: Option<f64>,
    pub industry: Option<String>,
    pub name: Option<String>,
}

/// A position with market value, cost and profit/loss.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    #[serde(flatten)]
    pub raw: RawPosition,
    pub cost: f64,
    pub market_value: Option<f64>,
    pub pnl: Option<f64>,
    pub pnl_pct: Option<f64>,
    #[serde(rename = "dayPnL")]
    pub day_pnl: Option<f64>,
    pub day_pct: Option<f64>,
    pub day_in_base: bool,
}

pub fn value_position(raw: &RawPosition) -> Position {
    let mut raw = raw.clone();
    let multiplier = if raw.multiplier > 0.0 { raw.multiplier } else { 1.0 };
    raw.multiplier = multiplier;
    let cost = raw.avg_cost * raw.quantity;
    let price = raw.price.filter(|p| p.is_finite() && *p > 0.0);
    let market_value = price.map(|p| p * raw.quantity * multiplier);
    let pnl = market_value.map(|mv| mv - cost);
    let pnl_pct = pnl.filter(|_| cost != 0.0).map(|p| p / cost.abs() * 100.0);
    // Today's change. IBKR's market value tells which currency its P&L is in:
    // if it matches ours it's the position's currency, otherwise the account's.
    let (mut day_pnl, mut day_pct, mut day_in_base) = (None, None, false);
    if let Some(d) = raw.daily_pnl.filter(|v| v.is_finite()) {
        day_pnl = Some(d);
        let start = raw.pnl_value.filter(|v| v.is_finite()).map(|v| v - d);
        if let Some(s) = start.filter(|s| *s != 0.0) {
            day_pct = Some(d / s.abs() * 100.0);
        }
        if let (Some(pv), Some(mv)) = (raw.pnl_value.filter(|v| v.is_finite()), market_value.filter(|v| *v != 0.0)) {
            day_in_base = (pv / mv - 1.0).abs() > 0.05;
        }
    }
    Position { raw, cost, market_value, pnl, pnl_pct, day_pnl, day_pct, day_in_base }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Total {
    pub currency: String,
    pub market_value: f64,
    pub cost: f64,
    pub pnl: f64,
    pub missing: u32,
    #[serde(rename = "dayPnL")]
    pub day_pnl: Option<f64>,
    pub pnl_pct: Option<f64>,
}

/// Totals per currency. Positions without a price yet are left out of the
/// value and P/L, and counted in `missing`.
pub fn totals_by_currency(valued: &[Position]) -> Vec<Total> {
    let mut order: Vec<String> = Vec::new();
    let mut totals: BTreeMap<String, Total> = BTreeMap::new();
    for p in valued {
        let c = p.raw.currency.clone();
        let t = totals.entry(c.clone()).or_insert_with(|| {
            order.push(c.clone());
            Total { currency: c.clone(), market_value: 0.0, cost: 0.0, pnl: 0.0, missing: 0, day_pnl: None, pnl_pct: None }
        });
        if let (Some(d), false) = (p.day_pnl, p.day_in_base) {
            t.day_pnl = Some(t.day_pnl.unwrap_or(0.0) + d);
        }
        match p.market_value {
            None => t.missing += 1,
            Some(mv) => {
                t.market_value += mv;
                t.cost += p.cost;
                t.pnl += p.pnl.unwrap_or(0.0);
            }
        }
    }
    let mut out: Vec<Total> = order
        .into_iter()
        .map(|c| {
            let mut t = totals.remove(&c).unwrap();
            t.pnl_pct = if t.cost != 0.0 { Some(t.pnl / t.cost.abs() * 100.0) } else { None };
            t
        })
        .collect();
    out.sort_by(|a, b| b.market_value.abs().total_cmp(&a.market_value.abs()));
    out
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseTotal {
    pub currency: String,
    pub market_value: f64,
    pub cost: f64,
    pub pnl: f64,
    #[serde(rename = "dayPnL")]
    pub day_pnl: Option<f64>,
    pub missing: u32,
    pub pnl_pct: Option<f64>,
    pub currencies: usize,
}

/// The one base currency of the accounts and every rate into it, or None.
fn base_and_rates(accounts: &[Account]) -> (Option<String>, BTreeMap<String, f64>) {
    let mut bases: Vec<&str> = accounts.iter().filter_map(|a| a.currency.as_deref()).filter(|c| !c.is_empty()).collect();
    bases.sort();
    bases.dedup();
    let mut rates = BTreeMap::new();
    for a in accounts {
        if let Some(r) = &a.rates {
            rates.extend(r.iter().map(|(k, v)| (k.clone(), *v)));
        }
    }
    let base = if bases.len() == 1 { Some(bases[0].to_string()) } else { None };
    if let Some(b) = &base {
        rates.insert(b.clone(), 1.0);
    }
    (base, rates)
}

/// All positions in the account's base currency, using IBKR's exchange rates.
/// None when the accounts have different base currencies or a rate is
/// missing, so a partial sum is never shown as the total.
pub fn total_in_base(totals: &[Total], accounts: &[Account]) -> Option<BaseTotal> {
    let (base, rates) = base_and_rates(accounts);
    let base = base?;
    if totals.is_empty() {
        return None;
    }
    let mut sum = BaseTotal { currency: base, market_value: 0.0, cost: 0.0, pnl: 0.0, day_pnl: Some(0.0), missing: 0, pnl_pct: None, currencies: totals.len() };
    let mut day_known = true;
    let mut day = 0.0;
    for t in totals {
        let rate = rates.get(&t.currency).copied().filter(|r| r.is_finite() && *r > 0.0)?;
        sum.market_value += t.market_value * rate;
        sum.cost += t.cost * rate;
        sum.pnl += t.pnl * rate;
        sum.missing += t.missing;
        match t.day_pnl {
            None => day_known = false,
            Some(d) => day += d * rate,
        }
    }
    sum.day_pnl = if day_known { Some(day) } else { None };
    sum.pnl_pct = if sum.cost != 0.0 { Some(sum.pnl / sum.cost.abs() * 100.0) } else { None };
    Some(sum)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Built {
    pub positions: Vec<Position>,
    pub totals: Vec<Total>,
    pub base_total: Option<BaseTotal>,
}

/// Sorted, valued positions plus totals, ready for the window.
pub fn build_portfolio(raw: &[RawPosition], accounts: &[Account]) -> Built {
    let mut positions: Vec<Position> = raw.iter().map(value_position).collect();
    positions.sort_by(|a, b| {
        b.market_value.unwrap_or(0.0).abs().total_cmp(&a.market_value.unwrap_or(0.0).abs()).then_with(|| a.raw.symbol.cmp(&b.raw.symbol))
    });
    let totals = totals_by_currency(&positions);
    let base_total = total_in_base(&totals, accounts);
    Built { positions, totals, base_total }
}

fn type_name(sec_type: &str) -> String {
    match sec_type {
        "STK" => "Stocks",
        "OPT" => "Options",
        "FUT" => "Futures",
        "ETF" => "ETFs",
        "BOND" => "Bonds",
        "CASH" => "Forex",
        "FOP" => "Futures options",
        "WAR" => "Warrants",
        "FUND" => "Funds",
        other => other,
    }
    .to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Slice {
    pub label: String,
    pub value: f64,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Allocation {
    pub currency: String,
    pub total: f64,
    pub by_currency: Vec<Slice>,
    pub by_industry: Option<Vec<Slice>>,
    pub by_type: Option<Vec<Slice>>,
    pub holdings: Vec<Slice>,
}

/// Where the money is: shares of gross position value (shorts count by size)
/// by currency, industry, type and largest holdings, in the base currency.
/// None when positions in several currencies can't be converted.
pub fn allocation(positions: &[Position], accounts: &[Account]) -> Option<Allocation> {
    let priced: Vec<&Position> = positions.iter().filter(|p| p.market_value.is_some_and(|v| v != 0.0)).collect();
    if priced.is_empty() {
        return None;
    }
    let mut currencies: Vec<&str> = priced.iter().map(|p| p.raw.currency.as_str()).collect();
    currencies.sort();
    currencies.dedup();
    let (mut base, mut rates) = base_and_rates(accounts);
    if base.is_none() && currencies.len() == 1 {
        base = Some(currencies[0].to_string());
        rates.insert(currencies[0].to_string(), 1.0);
    }
    let base = base?;
    if currencies.iter().any(|c| !rates.get(*c).is_some_and(|r| r.is_finite() && *r > 0.0)) {
        return None;
    }
    let rows: Vec<(&Position, f64)> = priced.iter().map(|p| (*p, p.market_value.unwrap().abs() * rates[&p.raw.currency])).collect();
    let total: f64 = rows.iter().map(|r| r.1).sum();
    let group = |key_of: &dyn Fn(&Position) -> String, limit: usize| -> Vec<Slice> {
        let mut order: Vec<String> = Vec::new();
        let mut sums: BTreeMap<String, f64> = BTreeMap::new();
        for (p, size) in &rows {
            let key = key_of(p);
            if !sums.contains_key(&key) {
                order.push(key.clone());
            }
            *sums.entry(key).or_insert(0.0) += size;
        }
        let mut sorted: Vec<Slice> = order.into_iter().map(|label| {
            let value = sums[&label];
            Slice { label, value, share: value / total * 100.0 }
        }).collect();
        sorted.sort_by(|a, b| b.value.total_cmp(&a.value));
        if sorted.len() <= limit {
            return sorted;
        }
        // Fold the tail into one "Other" row instead of an endless list.
        let rest = sorted.split_off(limit - 1);
        let value: f64 = rest.iter().map(|x| x.value).sum();
        sorted.push(Slice { label: format!("Other ({})", rest.len()), value, share: value / total * 100.0 });
        sorted
    };
    let mut types: Vec<&str> = rows.iter().map(|r| r.0.raw.sec_type.as_str()).collect();
    types.sort();
    types.dedup();
    let has_industry = rows.iter().any(|r| r.0.raw.industry.as_deref().is_some_and(|i| !i.is_empty()));
    Some(Allocation {
        currency: base,
        total,
        by_currency: group(&|p| p.raw.currency.clone(), 6),
        by_industry: has_industry.then(|| group(&|p| p.raw.industry.clone().filter(|i| !i.is_empty()).unwrap_or_else(|| "Unknown".into()), 6)),
        by_type: (types.len() > 1).then(|| group(&|p| type_name(&p.raw.sec_type), 6)),
        holdings: group(&|p| p.raw.symbol.clone(), 6),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pos(symbol: &str, currency: &str, quantity: f64, avg_cost: f64, price: Option<f64>) -> RawPosition {
        RawPosition {
            key: symbol.into(),
            account: "DU1".into(),
            symbol: symbol.into(),
            sec_type: "STK".into(),
            currency: currency.into(),
            quantity,
            avg_cost,
            multiplier: 1.0,
            price,
            ..Default::default()
        }
    }

    fn account(base: &str, rates: &[(&str, f64)]) -> Account {
        Account { id: "DU1".into(), currency: Some(base.into()), rates: Some(rates.iter().map(|(k, v)| (k.to_string(), *v)).collect()), ..Default::default() }
    }

    #[test]
    fn values_a_position() {
        let p = value_position(&pos("AAPL", "USD", 10.0, 100.0, Some(110.0)));
        assert_eq!((p.cost, p.market_value, p.pnl), (1000.0, Some(1100.0), Some(100.0)));
        assert_eq!(p.pnl_pct, Some(10.0));
        let short = value_position(&pos("X", "USD", -10.0, 100.0, Some(90.0)));
        assert_eq!(short.pnl, Some(100.0));
        assert_eq!(short.pnl_pct, Some(10.0));
        let mut opt = pos("AAPL 270115C00200000", "USD", 2.0, 350.0, Some(4.0));
        opt.multiplier = 100.0;
        opt.sec_type = "OPT".into();
        let o = value_position(&opt);
        assert_eq!((o.cost, o.market_value, o.pnl), (700.0, Some(800.0), Some(100.0)));
        assert_eq!(value_position(&pos("A", "USD", 1.0, 1.0, None)).market_value, None);
    }

    #[test]
    fn day_pnl_currency() {
        let mut raw = pos("NESN", "CHF", 10.0, 80.0, Some(90.0));
        raw.daily_pnl = Some(10.0);
        raw.pnl_value = Some(900.0);
        let p = value_position(&raw);
        assert!(!p.day_in_base);
        assert!((p.day_pct.unwrap() - 10.0 / 890.0 * 100.0).abs() < 1e-9);
        raw.pnl_value = Some(1008.0);
        assert!(value_position(&raw).day_in_base);
    }

    #[test]
    fn totals_and_base() {
        let built = build_portfolio(&[pos("AAPL", "USD", 10.0, 100.0, Some(110.0)), pos("NESN", "CHF", 10.0, 80.0, Some(90.0)), pos("MSFT", "USD", 1.0, 1.0, None)], &[account("USD", &[("CHF", 1.1)])]);
        assert_eq!(built.positions[0].raw.symbol, "AAPL");
        assert_eq!(built.totals[0].currency, "USD");
        assert_eq!(built.totals[0].missing, 1);
        let base = built.base_total.unwrap();
        assert!((base.market_value - (1100.0 + 990.0)).abs() < 1e-9);
        assert_eq!(base.currencies, 2);
        let no_rate = build_portfolio(&[pos("NESN", "CHF", 1.0, 1.0, Some(1.0))], &[account("USD", &[])]);
        assert_eq!(no_rate.base_total, None);
    }

    #[test]
    fn allocation_groups_and_folds() {
        let raws: Vec<RawPosition> = (0..8).map(|i| pos(&format!("S{i}"), "USD", 1.0, 1.0, Some(10.0 + i as f64))).collect();
        let valued: Vec<Position> = raws.iter().map(value_position).collect();
        let a = allocation(&valued, &[]).unwrap();
        assert_eq!(a.currency, "USD");
        assert_eq!(a.holdings.len(), 6);
        assert_eq!(a.holdings[5].label, "Other (3)");
        assert_eq!(a.by_industry, None);
        assert_eq!(a.by_type, None);
        let mixed = vec![value_position(&pos("A", "USD", 1.0, 1.0, Some(1.0))), value_position(&pos("B", "CHF", 1.0, 1.0, Some(1.0)))];
        assert_eq!(allocation(&mixed, &[]), None);
    }
}
