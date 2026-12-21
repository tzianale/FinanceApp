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

function showNotice(title, text) {
  els.noticeTitle.textContent = title;
  els.noticeText.textContent = text;
  els.notice.classList.remove("hidden");
  els.tableWrap.classList.add("hidden");
  els.totals.replaceChildren();
  els.accounts.textContent = "";
}

function renderTotals(totals) {
  els.totals.classList.toggle("hidden", !totals.length);
  els.totals.replaceChildren(
    ...totals.map((t) => {
      const cell = el("div", "px-5 py-4");
      cell.append(el("p", "figure-label", `Positions in ${t.currency}`));
      cell.append(el("p", "mt-1 font-display text-2xl font-semibold tabular-nums text-granite-900", `${money.format(t.marketValue)} ${t.currency}`));
      const pnl = el("p", `font-display text-sm font-semibold tabular-nums ${tone(t.pnl)}`);
      pnl.textContent = `${signed(t.pnl)} ${t.currency}` + (t.pnlPct !== null ? ` (${signed(t.pnlPct)}%)` : "") + " unrealized";
      cell.append(pnl);
      if (t.missing) cell.append(el("p", "mt-1 text-xs text-granite-600", `${t.missing} without a price yet`));
      return cell;
    })
  );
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
    el("td", "px-4 py-3 text-slate-900", value),
    pnlCell
  );
  return tr;
}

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
        figure("Cash", fmt(a.cash)),
        figure("Buying power", fmt(a.buyingPower))
      );
      band.append(grid);
      return band;
    })
  );
}

function render(portfolio) {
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
  const accounts = [...new Set(portfolio.positions.map((p) => p.account))];
  els.accounts.textContent = portfolio.demo
    ? "Demo account"
    : accounts.length === 1
      ? `Account ${accounts[0]}`
      : `${accounts.length} accounts`;
  renderTotals(portfolio.totals);
  els.positions.replaceChildren(...portfolio.positions.map((p) => renderRow(p, accounts.length > 1)));
}

window.api.onPortfolio(render);
window.api.onStatus((state) => paintStatus(els.status, state));
window.api.getPortfolio().then(render);
window.api.getState().then(({ status }) => paintStatus(els.status, status));
