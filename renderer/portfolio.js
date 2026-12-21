const els = {
  status: document.getElementById("status"),
  accounts: document.getElementById("accounts"),
  account: document.getElementById("account"),
  notice: document.getElementById("notice"),
  noticeTitle: document.getElementById("notice-title"),
  noticeText: document.getElementById("notice-text"),
  totals: document.getElementById("totals"),
  tableWrap: document.getElementById("table-wrap"),
  positions: document.getElementById("positions"),
  ordersSection: document.getElementById("orders-section"),
  ordersWrap: document.getElementById("orders-wrap"),
  ordersEmpty: document.getElementById("orders-empty"),
  orders: document.getElementById("orders"),
  tradesSection: document.getElementById("trades-section"),
  tradesWrap: document.getElementById("trades-wrap"),
  tradesEmpty: document.getElementById("trades-empty"),
  trades: document.getElementById("trades"),
};

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (v) => `${v > 0 ? "+" : ""}${money.format(v)}`;
const tone = (v) => (v > 0 ? "text-emerald-700" : v < 0 ? "text-red-700" : "text-slate-700");

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setShown(node, shown) {
  node.classList.toggle("hidden", !shown);
  node.classList.toggle("flex", shown);
}

function showNotice(title, text) {
  els.noticeTitle.textContent = title;
  els.noticeText.textContent = text;
  els.notice.classList.remove("hidden");
  els.tableWrap.classList.add("hidden");
  setShown(document.getElementById("positions-head"), false);
  els.totals.replaceChildren();
  els.accounts.textContent = "";
}

function totalCell(title, t) {
  const cell = el("div", "px-5 py-4");
  cell.append(el("p", "figure-label", title));
  cell.append(el("p", "mt-1 font-display text-2xl font-semibold tabular-nums text-granite-900", `${money.format(t.marketValue)} ${t.currency}`));
  if (t.dayPnL !== null && t.dayPnL !== undefined) {
    cell.append(el("p", `font-display text-sm font-semibold tabular-nums ${tone(t.dayPnL)}`, `${signed(t.dayPnL)} ${t.currency} today`));
  }
  const pnl = el("p", `font-display text-sm font-semibold tabular-nums ${tone(t.pnl)}`);
  pnl.textContent = `${signed(t.pnl)} ${t.currency}` + (t.pnlPct !== null ? ` (${signed(t.pnlPct)}%)` : "") + " unrealized";
  cell.append(pnl);
  if (t.missing) cell.append(el("p", "mt-1 text-xs text-granite-600", `${t.missing} without a price yet`));
  return cell;
}

function renderTotals(totals, baseTotal) {
  const cells = totals.map((t) => totalCell(`Positions in ${t.currency}`, t));
  // With several currencies, lead with everything converted to the base currency.
  if (baseTotal && totals.length > 1) {
    const all = totalCell(`All positions in ${baseTotal.currency}`, baseTotal);
    all.classList.add("bg-granite-50");
    cells.unshift(all);
  }
  els.totals.classList.toggle("hidden", !cells.length);
  els.totals.replaceChildren(...cells);
}

function renderRow(p, showAccount) {
  const tr = el("tr", "transition-colors hover:bg-granite-50");

  const name = el("th", "px-4 py-3 text-left font-normal");
  name.scope = "row";
  const title = el("span", "font-display text-[17px] font-semibold text-granite-900", p.symbol);
  name.append(title);
  if (p.delayed) name.append(" ", el("span", "pill ml-1 border border-amber-300 bg-amber-50 text-amber-900", "Delayed"));
  const meta = [p.secType !== "STK" ? p.secType : null, p.currency, showAccount ? p.account : null].filter(Boolean);
  name.append(el("span", "block text-xs text-slate-600", meta.join(" · ")));

  const price = p.price !== null ? money.format(p.price) : "–";
  const value = p.marketValue !== null ? money.format(p.marketValue) : "–";
  // Today's change; IBKR sometimes reports it in the account's base currency.
  const dayCell = el("td", `px-4 py-3 font-display font-semibold ${p.dayPnL !== null ? tone(p.dayPnL) : "text-granite-600"}`);
  if (p.dayPnL !== null) {
    const base = baseCurrency.get(p.account);
    dayCell.append(el("span", "block", signed(p.dayPnL) + (p.dayInBase && base ? ` ${base}` : "")));
    if (p.dayPct !== null) dayCell.append(el("span", "block text-xs", `${signed(p.dayPct)}%`));
  } else {
    dayCell.textContent = "–";
  }

  const pnlCell = el("td", `px-4 py-3 font-display font-semibold ${p.pnl !== null ? tone(p.pnl) : "text-slate-600"}`);
  if (p.pnl !== null) {
    pnlCell.append(el("span", "block", signed(p.pnl)));
    if (p.pnlPct !== null) pnlCell.append(el("span", "block text-xs", `${signed(p.pnlPct)}%`));
  } else {
    pnlCell.textContent = "–";
  }

  tr.append(
    name,
    el("td", "px-4 py-3", number.format(p.quantity)),
    el("td", "px-4 py-3 text-slate-700", money.format(p.multiplier > 1 ? p.avgCost / p.multiplier : p.avgCost)),
    el("td", "px-4 py-3 text-slate-900", price),
    dayCell,
    el("td", "px-4 py-3 text-slate-900", value),
    pnlCell
  );
  return tr;
}

/** "USD 5,210.15 · CHF 2,866.07" when the account holds more than one currency. */
function cashNote(account) {
  const entries = Object.entries(account.cashByCurrency ?? {}).filter(([, v]) => Number.isFinite(v) && v !== 0);
  if (entries.length < 2 && (entries.length === 0 || entries[0][0] === account.currency)) return null;
  return entries
    .sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]))
    .map(([cur, v]) => `${cur} ${money.format(v)}`)
    .join(" · ");
}

// Account id -> base currency, for amounts IBKR reports in the base currency.
const baseCurrency = new Map();

/** Balances and today's P/L for each account, on one fir-green band above the positions. */
function renderAccounts(accounts) {
  const shown = (accounts ?? []).filter((a) => Number.isFinite(a.netLiquidation) || Number.isFinite(a.dailyPnL));
  els.account.classList.toggle("hidden", !shown.length);
  els.account.classList.toggle("flex", shown.length > 0);
  els.account.replaceChildren(
    ...shown.map((a) => {
      const band = el("div", "overflow-hidden rounded-plate bg-fir text-white");
      if (shown.length > 1) band.append(el("h2", "border-b border-fir-600 px-5 py-2 font-display text-sm font-semibold uppercase tracking-[0.08em] text-fir-100", `Account ${a.id}`));
      const grid = el("dl", "grid sm:grid-cols-2 lg:grid-cols-4 [&>div]:border-fir-600 [&>div]:px-5 [&>div]:py-4 max-lg:[&>div]:border-b lg:[&>div+div]:border-l");
      const cur = a.currency ? ` ${a.currency}` : "";
      const figure = (title, value, toneClass, note) => {
        const cell = el("div");
        cell.append(el("dt", "font-display text-xs font-semibold uppercase tracking-[0.08em] text-fir-100", title));
        cell.append(el("dd", `mt-1 font-display text-[28px] font-semibold leading-tight tabular-nums ${toneClass ?? "text-white"}`, value));
        if (note) cell.append(el("dd", "text-xs text-fir-100", note));
        return cell;
      };
      const fmt = (v) => (Number.isFinite(v) ? `${money.format(v)}${cur}` : "–");
      const pnlTone = (v) => (v > 0 ? "text-emerald-300" : v < 0 ? "text-red-300" : "text-white");
      grid.append(
        figure("Net liquidation", fmt(a.netLiquidation)),
        figure(
          "Today's P/L",
          Number.isFinite(a.dailyPnL) ? `${signed(a.dailyPnL)}${cur}` : "–",
          Number.isFinite(a.dailyPnL) ? pnlTone(a.dailyPnL) : undefined,
          Number.isFinite(a.realizedPnL) && a.realizedPnL !== 0 ? `${signed(a.realizedPnL)}${cur} realized` : null
        ),
        figure("Cash", fmt(a.cash), undefined, cashNote(a)),
        figure("Buying power", fmt(a.buyingPower))
      );
      band.append(grid);
      return band;
    })
  );
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayTimeFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function when(time) {
  if (time === null) return "–";
  const d = new Date(time);
  return d.toDateString() === new Date().toDateString() ? `Today ${timeFormat.format(d)}` : dayTimeFormat.format(d);
}

function sidePill(side, past) {
  const word = side === "sell" ? (past ? "Sold" : "Sell") : past ? "Bought" : "Buy";
  return el("span", "pill border border-granite-300 text-granite-800", word);
}

function stockCell(item, showAccount) {
  const th = el("th", "px-4 py-3 text-left font-normal");
  th.scope = "row";
  th.append(el("span", "font-display text-[17px] font-semibold text-granite-900", item.symbol));
  const meta = [item.secType && item.secType !== "STK" ? item.secType : null, item.currency, showAccount ? item.account : null].filter(Boolean);
  th.append(el("span", "block text-xs text-granite-600", meta.join(" · ")));
  return th;
}

function renderActivity(activity, showAccount) {
  const show = Boolean(activity?.supported && activity.loaded);
  els.ordersSection.classList.toggle("hidden", !show);
  els.tradesSection.classList.toggle("hidden", !show);
  if (!show) return;

  const { orders, trades } = activity;
  els.ordersEmpty.classList.toggle("hidden", orders.length > 0);
  document.querySelector('[data-export="orders"]').disabled = orders.length === 0;
  els.ordersWrap.classList.toggle("hidden", orders.length === 0);
  els.orders.replaceChildren(
    ...orders.map((o) => {
      const tr = el("tr", "transition-colors hover:bg-granite-50");
      const side = el("td", "px-4 py-3 text-left");
      side.append(sidePill(o.side, false));
      const qty = o.filled ? `${number.format(o.filled)} of ${number.format(o.quantity)}` : number.format(o.quantity);
      const status = el("td", "px-4 py-3 text-left");
      const working = o.status === "Submitted";
      const lamp = el("span", `lamp ${working ? "lamp-on" : "lamp-off"} mr-2 inline-block align-middle`);
      lamp.setAttribute("aria-hidden", "true");
      status.append(lamp, el("span", "font-display font-semibold text-granite-800", o.statusText));
      tr.append(
        stockCell(o, showAccount),
        side,
        el("td", "px-4 py-3 text-granite-900", qty),
        el("td", "px-4 py-3 text-left text-granite-900", o.orderText),
        el("td", "px-4 py-3 text-left text-granite-700", o.tif === "GTC" ? "Until cancelled" : o.tif === "DAY" ? "Today" : o.tif),
        status
      );
      return tr;
    })
  );

  els.tradesEmpty.classList.toggle("hidden", trades.length > 0);
  document.querySelector('[data-export="trades"]').disabled = trades.length === 0;
  els.tradesWrap.classList.toggle("hidden", trades.length === 0);
  els.trades.replaceChildren(
    ...trades.map((t) => {
      const tr = el("tr", "transition-colors hover:bg-granite-50");
      const side = el("td", "px-4 py-3 text-left");
      side.append(sidePill(t.side, true));
      const commission = t.commission !== null ? `${money.format(t.commission)} ${t.commissionCurrency ?? ""}`.trim() : "–";
      tr.append(
        el("td", "px-4 py-3 text-left text-granite-700", when(t.time)),
        stockCell(t, showAccount),
        side,
        el("td", "px-4 py-3 text-granite-900", number.format(t.shares)),
        el("td", "px-4 py-3 text-granite-900", t.price !== null ? money.format(t.price) : "–"),
        el("td", "px-4 py-3 text-granite-700", commission),
        el("td", `px-4 py-3 font-display font-semibold ${t.realizedPnL !== null ? tone(t.realizedPnL) : "text-granite-600"}`, t.realizedPnL !== null ? signed(t.realizedPnL) : "–")
      );
      return tr;
    })
  );
}

function render(portfolio) {
  baseCurrency.clear();
  for (const a of portfolio.accounts ?? []) if (a.currency) baseCurrency.set(a.id, a.currency);
  renderActivity(portfolio.activity, (portfolio.accounts ?? []).length > 1);
  renderAccounts(portfolio.accounts);
  if (!portfolio.supported) {
    showNotice("Portfolio needs Interactive Brokers", "Switch the price feed to IBKR in Settings to see your positions.");
    return;
  }
  if (!portfolio.loaded) {
    showNotice("Loading positions…", "Waiting for TWS or IB Gateway.");
    return;
  }
  if (portfolio.positions.length === 0) {
    showNotice("No open positions", "Positions in your IBKR account show up here.");
    return;
  }

  els.notice.classList.add("hidden");
  els.tableWrap.classList.remove("hidden");
  setShown(document.getElementById("positions-head"), true);
  const accounts = [...new Set(portfolio.positions.map((p) => p.account))];
  els.accounts.textContent = portfolio.demo
    ? "Demo account"
    : accounts.length === 1
      ? `Account ${accounts[0]}`
      : `${accounts.length} accounts`;
  renderTotals(portfolio.totals, portfolio.baseTotal);
  renderAccountHistory(portfolio.accountHistory, portfolio.demo);
  renderAllocation(portfolio.allocation);
  els.positions.replaceChildren(...portfolio.positions.map((p) => renderRow(p, accounts.length > 1)));
}

window.api.onPortfolio(render);
window.api.onStatus((state) => paintStatus(els.status, state));
window.api.getPortfolio().then(render);
window.api.getState().then(({ status }) => paintStatus(els.status, status));

// CSV export: main asks where to save; the status line tells screen readers how it went.
for (const button of document.querySelectorAll(".export-csv")) {
  button.addEventListener("click", async () => {
    button.disabled = true;
    const result = await window.api.exportCsv(button.dataset.export);
    button.disabled = false;
    const status = document.getElementById("export-status");
    if (result.ok) {
      status.textContent = `Saved ${result.filePath}`;
      button.textContent = "Saved";
      setTimeout(() => (button.textContent = "Export CSV"), 2500);
    } else if (!result.canceled) {
      status.textContent = result.error;
    }
  });
}

// Order tickets: open ones, and today's finished ones.
let trading = null;
const ticketButtons = ticketActions(() => trading);

function renderTickets(state) {
  trading = state;
  const section = document.getElementById("tickets-section");
  section.classList.toggle("hidden", !state.supported);
  if (!state.supported) return;
  const today = new Date().toDateString();
  const shown = state.proposals.filter(
    (p) => ["proposed", "sending", "working"].includes(p.status) || new Date(p.createdAt).toDateString() === today
  );
  const money = (v) => `${Math.round(v).toLocaleString()} ${state.account?.currency ?? ""}`.trim();
  document.getElementById("tickets-note").textContent = state.limits.enabled
    ? `${state.account ? `${state.account.id}, ${state.demo ? "demo" : state.account.paper ? "paper" : "live: tickets can't be sent"}` : "No account"} · sent today ${money(state.sentToday)} of ${money(state.limits.maxDayValue)}`
    : "";
  const empty = document.getElementById("tickets-empty");
  empty.textContent = state.limits.enabled
    ? "No tickets today. Ask the Assistant for a trade and its ticket shows up here for you to review."
    : "Order tickets are off. Turn them on in Settings to let the Assistant draft paper orders for you to review.";
  empty.classList.toggle("hidden", shown.length > 0);
  document.getElementById("tickets").replaceChildren(...shown.map((p) => ticketCard(p, ticketButtons)));
}

window.api.trading.onUpdate(renderTickets);
window.api.trading.get().then(renderTickets);
