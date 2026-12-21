/**
 * Trades and open orders from IBKR, kept free of Electron and the TWS
 * connection so they can be tested alone. Read-only: nothing here sends orders.
 */

// TWS sends this when a number doesn't apply, e.g. no realized P/L on a buy.
const clean = (v) => (Number.isFinite(Number(v)) && Math.abs(Number(v)) < 1e300 ? Number(v) : null);

/** Offset of a time zone from UTC at a moment, in milliseconds. */
function zoneOffset(utc, zone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(utc);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - utc;
}

/**
 * Execution time as TWS writes it: "20261221  14:32:10", "20261221-14:32:10"
 * or with a zone, "20261221 14:32:10 US/Eastern". Without a zone it is the
 * local time of the computer running TWS, which is assumed to be this one.
 * Returns epoch milliseconds, or null.
 */
export function parseExecTime(text) {
  const m = /^(\d{4})(\d{2})(\d{2})[\s-]+(\d{1,2}):(\d{2}):(\d{2})(?:\s+(\S+))?/.exec(String(text ?? "").trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const zone = m[7];
  if (!zone) return new Date(y, mo - 1, d, h, mi, s).getTime();
  try {
    const guess = Date.UTC(y, mo - 1, d, h, mi, s);
    const first = guess - zoneOffset(guess, zone);
    return guess - zoneOffset(first, zone); // second pass settles daylight saving edges
  } catch {
    return new Date(y, mo - 1, d, h, mi, s).getTime(); // unknown zone name
  }
}

/** The parts of an execution the app keeps. */
export function executionView(contract, exec) {
  return {
    execId: exec.execId,
    orderKey: exec.permId ? `perm:${exec.permId}` : `exec:${exec.execId}`,
    time: parseExecTime(exec.time),
    account: exec.acctNumber,
    symbol: contract.localSymbol || contract.symbol,
    secType: contract.secType,
    currency: contract.currency,
    side: exec.side === "SLD" ? "sell" : "buy",
    shares: Number(exec.shares),
    price: Number(exec.price),
  };
}

/**
 * Groups partial fills of one order into one trade: total shares, average
 * price, summed commission and realized P/L. Newest first.
 * @param {Iterable} executions executionView() results
 * @param {Map<string, {commission, currency, realizedPNL}>} commissions by execId
 */
export function buildTrades(executions, commissions = new Map()) {
  const byOrder = new Map();
  for (const e of executions) {
    const t = byOrder.get(e.orderKey) ?? {
      key: e.orderKey, account: e.account, symbol: e.symbol, secType: e.secType, currency: e.currency,
      side: e.side, shares: 0, value: 0, time: null, commission: null, commissionCurrency: null, realizedPnL: null, fills: 0,
    };
    t.shares += e.shares;
    t.value += e.shares * e.price;
    t.fills += 1;
    if (e.time !== null && (t.time === null || e.time > t.time)) t.time = e.time;
    const c = commissions.get(e.execId);
    if (c) {
      const commission = clean(c.commission);
      if (commission !== null) {
        t.commission = (t.commission ?? 0) + commission;
        t.commissionCurrency = c.currency || t.commissionCurrency;
      }
      const realized = clean(c.realizedPNL);
      if (realized !== null) t.realizedPnL = (t.realizedPnL ?? 0) + realized;
    }
    byOrder.set(e.orderKey, t);
  }
  return [...byOrder.values()]
    .map(({ value, ...t }) => ({ ...t, price: t.shares ? value / t.shares : null }))
    .sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
}

// Statuses of orders that are done; they leave the open orders list.
const FINISHED = new Set(["Filled", "Cancelled", "ApiCancelled", "Inactive"]);

export const isFinishedOrder = (status) => FINISHED.has(status);

/** An open order as the Portfolio page shows it, or null once it is done. */
export function orderView(contract, order, orderState) {
  const status = orderState?.status ?? "";
  if (isFinishedOrder(status)) return null;
  return {
    key: order.permId ? `perm:${order.permId}` : `order:${order.orderId}`,
    account: order.account,
    symbol: contract.localSymbol || contract.symbol,
    secType: contract.secType,
    currency: contract.currency,
    side: order.action === "SELL" || order.action === "SSHORT" ? "sell" : "buy",
    quantity: Number(order.totalQuantity),
    filled: 0,
    type: order.orderType,
    limit: clean(order.lmtPrice),
    stop: clean(order.auxPrice),
    tif: order.tif || "DAY",
    status,
  };
}

/** Plain words for an order's type and prices, e.g. "Limit 215.00" or "Stop 112.00". */
export function describeOrderType(o, format = (v) => v.toFixed(2)) {
  const lmt = o.limit !== null && o.limit !== 0 ? format(o.limit) : null;
  const stp = o.stop !== null && o.stop !== 0 ? format(o.stop) : null;
  switch (o.type) {
    case "MKT": return "Market";
    case "LMT": return lmt ? `Limit ${lmt}` : "Limit";
    case "STP": return stp ? `Stop ${stp}` : "Stop";
    case "STP LMT": return [stp && `Stop ${stp}`, lmt && `limit ${lmt}`].filter(Boolean).join(", ") || "Stop limit";
    case "TRAIL": return "Trailing stop";
    case "MOC": return "Market on close";
    case "LOC": return lmt ? `Limit on close ${lmt}` : "Limit on close";
    default: return o.type || "Order";
  }
}

/** "Submitted" and friends, in words people use. */
export function describeOrderStatus(status) {
  switch (status) {
    case "Submitted": return "Working";
    case "PreSubmitted": return "Waiting";
    case "PendingSubmit":
    case "ApiPending": return "Sending";
    case "PendingCancel": return "Cancelling";
    default: return status || "Unknown";
  }
}
