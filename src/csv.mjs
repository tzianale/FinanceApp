/**
 * CSV files for the Portfolio page's export buttons. Plain RFC 4180:
 * comma separated, CRLF line ends, quotes doubled. Numbers are written
 * unformatted so spreadsheets read them as numbers.
 */

function cell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(Math.round(value * 1e6) / 1e6) : "";
  let text = String(value);
  // A leading =, +, - or @ makes spreadsheets run the cell as a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** @param {[string, (row) => any][]} columns header and value per column */
export function toCsv(rows, columns) {
  const lines = [columns.map(([name]) => cell(name)).join(",")];
  for (const row of rows) lines.push(columns.map(([, get]) => cell(get(row))).join(","));
  return lines.join("\r\n") + "\r\n";
}

const isoTime = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : "");

export const EXPORTS = {
  positions: {
    name: "positions",
    rows: (p) => p.positions,
    columns: [
      ["Account", (r) => r.account], ["Symbol", (r) => r.symbol], ["Name", (r) => r.name], ["Type", (r) => r.secType],
      ["Currency", (r) => r.currency], ["Quantity", (r) => r.quantity], ["Average cost", (r) => r.avgCost],
      ["Price", (r) => r.price], ["Market value", (r) => r.marketValue], ["Unrealized P/L", (r) => r.pnl],
      ["Unrealized P/L %", (r) => r.pnlPct], ["Today P/L", (r) => r.dayPnL], ["Industry", (r) => r.industry],
    ],
  },
  trades: {
    name: "trades",
    rows: (p) => p.activity?.trades ?? [],
    columns: [
      ["Time (UTC)", (r) => isoTime(r.time)], ["Account", (r) => r.account], ["Symbol", (r) => r.symbol],
      ["Type", (r) => r.secType], ["Side", (r) => (r.side === "sell" ? "Sell" : "Buy")], ["Quantity", (r) => r.shares],
      ["Price", (r) => r.price], ["Currency", (r) => r.currency], ["Commission", (r) => r.commission],
      ["Commission currency", (r) => r.commissionCurrency], ["Realized P/L", (r) => r.realizedPnL],
    ],
  },
  orders: {
    name: "orders",
    rows: (p) => p.activity?.orders ?? [],
    columns: [
      ["Account", (r) => r.account], ["Symbol", (r) => r.symbol], ["Type", (r) => r.secType],
      ["Side", (r) => (r.side === "sell" ? "Sell" : "Buy")], ["Quantity", (r) => r.quantity], ["Filled", (r) => r.filled],
      ["Order", (r) => r.orderText], ["Limit", (r) => r.limit], ["Stop", (r) => r.stop], ["Valid", (r) => r.tif],
      ["Status", (r) => r.statusText], ["Currency", (r) => r.currency],
    ],
  },
};

/** @returns {{ filename, text } | null} null for an unknown kind or nothing to export */
export function exportCsv(kind, portfolio, date = new Date()) {
  const spec = EXPORTS[kind];
  if (!spec || !portfolio) return null;
  const rows = spec.rows(portfolio);
  if (!rows.length) return null;
  const day = date.toISOString().slice(0, 10);
  return { filename: `financeapp-${spec.name}-${day}.csv`, text: toCsv(rows, spec.columns) };
}
