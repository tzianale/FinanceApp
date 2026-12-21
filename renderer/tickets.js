/**
 * Order tickets: the cards that show a proposed order and the dialog where
 * the user sends it. Everything here is drawn by the app from the
 * proposal's fields; nothing a proposal's source writes is rendered as markup.
 * Used by the Assistant and Portfolio pages.
 */

const TICKET_STATUS = {
  proposed: { label: "Waiting for you", lamp: "lamp-amber" },
  sending: { label: "Sending", lamp: "lamp-live" },
  working: { label: "Working", lamp: "lamp-live" },
  filled: { label: "Filled", lamp: "lamp-on" },
  "partly filled": { label: "Partly filled", lamp: "lamp-on" },
  declined: { label: "Declined", lamp: "lamp-off" },
  expired: { label: "Expired", lamp: "lamp-off" },
  cancelled: { label: "Cancelled", lamp: "lamp-off" },
  failed: { label: "Failed", lamp: "lamp-red" },
};

const ticketMoney = (v, currency) =>
  `${Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ""}`;
const ticketAgo = (ms) => {
  const min = Math.round((Date.now() - ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  return new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const OPTION_LABELS = {
  long_call: "Buy call", long_put: "Buy put", bull_call_spread: "Bull call spread",
  bear_put_spread: "Bear put spread", cash_secured_put: "Cash-secured put", covered_call: "Covered call",
};
const isOption = (p) => p.kind === "option";
/** "20270115" -> "15 Jan 27" */
const ticketExpiry = (e) => new Date(Date.UTC(+e.slice(0, 4), +e.slice(4, 6) - 1, +e.slice(6, 8))).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
/** "buy 230 call / sell 240 call, 15 Jan 27" */
const ticketLegs = (p) => `${p.legs.map((l) => `${l.action} ${l.strike} ${l.right === "C" ? "call" : "put"}`).join(" / ")}, ${ticketExpiry(p.legs[0].expiry)}`;

/** "Buy 4 AAPL", or "Bull call spread 2 × AAPL" */
const ticketTitle = (p) => (isOption(p) ? `${OPTION_LABELS[p.strategy] ?? "Option"} ${p.quantity} × ${p.symbol}` : `${p.side === "sell" ? "Sell" : "Buy"} ${p.quantity} ${p.symbol}`);

/** One ticket card. `actions` = { review, decline, cancel } callbacks. */
function ticketCard(p, actions) {
  const card = el("article", "ticket");
  card.dataset.id = p.id;
  if (p.status === "proposed") card.classList.add("ticket-open");

  const head = el("div", "flex flex-wrap items-center justify-between gap-x-4 gap-y-2");
  const title = el("div", "flex items-baseline gap-3");
  if (isOption(p)) {
    title.append(
      el("span", `pill ${p.side === "sell" ? "pill-sell" : "pill-buy"}`, OPTION_LABELS[p.strategy] ?? "Option"),
      el("span", "font-display text-lg font-semibold tabular-nums text-granite-900", `${p.quantity} × ${p.symbol}`),
      el("span", "font-display text-[15px] font-medium tabular-nums text-granite-700", `${ticketLegs(p)} · limit ${ticketMoney(p.limitPrice, p.currency)}`)
    );
  } else {
    title.append(
      el("span", `pill ${p.side === "sell" ? "pill-sell" : "pill-buy"}`, p.side === "sell" ? "Sell" : "Buy"),
      el("span", "font-display text-lg font-semibold tabular-nums text-granite-900", `${p.quantity} ${p.symbol}`),
      el("span", "font-display text-[15px] font-medium tabular-nums text-granite-700", `limit ${ticketMoney(p.limitPrice, p.currency)} · ${p.tif === "GTC" ? "until cancelled" : "today"}`)
    );
  }
  const status = TICKET_STATUS[p.status] ?? TICKET_STATUS.failed;
  const state = el("span", "chat-step text-granite-900");
  const lamp = el("span", `lamp ${status.lamp}`);
  lamp.setAttribute("aria-hidden", "true");
  const filled = p.status === "filled" && p.avgPrice ? ` at ${ticketMoney(p.avgPrice)}` : p.status === "partly filled" ? ` ${p.filled} of ${p.quantity}` : "";
  state.append(lamp, `${status.label}${filled}`);
  head.append(title, state);

  const meta = el(
    "p",
    "mt-1 text-sm text-granite-600",
    isOption(p)
      ? `Proposed by ${p.source.name} · ${ticketAgo(p.createdAt)} · ${p.strategy === "covered_call" ? "covered by your shares" : `most it can lose ${ticketMoney(p.maxLoss, p.currency)}`}`
      : `Proposed by ${p.source.name} · ${ticketAgo(p.createdAt)} · about ${ticketMoney(p.value, p.currency)}`
  );
  card.append(head, meta);
  if (p.reason) card.append(el("p", "mt-2 max-w-prose text-[15px] text-granite-800", `“${p.reason}”`));
  const note = p.history.at(-1)?.note;
  if (note && ["failed", "expired"].includes(p.status)) card.append(el("p", "mt-2 text-sm text-red-700", note));

  const buttons = el("div", "mt-3 flex flex-wrap gap-2");
  if (p.status === "proposed") {
    const review = el("button", "btn", "Review and send");
    review.type = "button";
    review.addEventListener("click", () => actions.review(p));
    const decline = el("button", "btn-quiet", "Decline");
    decline.type = "button";
    decline.addEventListener("click", () => actions.decline(p));
    buttons.append(review, decline);
  } else if (p.status === "working" || p.status === "sending") {
    const cancel = el("button", "btn-danger", "Cancel order");
    cancel.type = "button";
    cancel.addEventListener("click", () => actions.cancel(p));
    buttons.append(cancel);
  }
  if (buttons.children.length) card.append(buttons);
  return card;
}

/**
 * The review dialog. Shows the exact order, the account and every check;
 * the safe choice (Don't send) has focus, so Enter never sends by accident.
 */
const ticketDialog = (() => {
  let dialog = null;
  let current = null;
  let onDone = () => {};

  function build() {
    dialog = el("dialog", "sheet w-full max-w-lg");
    dialog.setAttribute("aria-labelledby", "ticket-dialog-title");
    const body = el("div", "flex flex-col gap-4 p-6");
    dialog.append(body);
    document.body.append(dialog);
    dialog.addEventListener("close", () => {
      current = null;
    });
    return body;
  }

  function row(label, value) {
    const div = el("div", "flex justify-between gap-6 border-b border-granite-200 py-2");
    div.append(el("dt", "figure-label self-center", label), el("dd", "text-right font-display text-[15px] font-semibold tabular-nums text-granite-900", value));
    return div;
  }

  function fill(p, trading, problems = null) {
    const body = dialog.firstChild;
    const title = el("h2", "font-display text-2xl font-semibold text-granite-900", `Send this order?`);
    title.id = "ticket-dialog-title";
    const account = trading.account;
    const banner = el(
      "p",
      "rounded-plate border border-signal-dark bg-signal-50 px-4 py-2 text-sm text-granite-900",
      account ? `${account.id} · ${trading.demo ? "simulated demo account" : account.paper ? "paper account, no real money" : "live account"}` : "No account connected"
    );
    const list = el("dl", "flex flex-col");
    if (isOption(p)) {
      const credit = p.side === "sell";
      list.append(
        row("Order", ticketTitle(p)),
        row("Contracts", ticketLegs(p)),
        row(credit ? "Limit (you receive)" : "Limit (you pay)", `${ticketMoney(p.limitPrice, p.currency)} per share`),
        row(credit ? "Premium received" : "Total cost", ticketMoney(p.value, p.currency)),
        row("Most it can lose", p.strategy === "covered_call" ? "Nothing beyond your shares" : ticketMoney(p.maxLoss, p.currency)),
        row("Valid", p.tif === "GTC" ? "Until cancelled" : "Today only"),
        row("Proposed by", p.source.name)
      );
    } else {
      list.append(
        row("Order", ticketTitle(p)),
        row("Limit price", ticketMoney(p.limitPrice, p.currency)),
        row("Valid", p.tif === "GTC" ? "Until cancelled" : "Today only"),
        row("Estimated value", ticketMoney(p.value, p.currency)),
        row("Proposed by", p.source.name)
      );
    }
    const parts = [title, banner, list];
    if (p.reason) parts.push(el("p", "text-[15px] text-granite-800", `“${p.reason}”`));

    const checks = el("ul", "flex flex-col gap-1");
    checks.setAttribute("aria-label", "Checks");
    for (const c of p.checks) {
      const li = el("li", `flex items-start gap-2 text-sm ${c.ok ? "text-granite-800" : "text-red-700"}`);
      li.append(el("span", `mt-0.5 font-display text-xs font-semibold uppercase tracking-[0.06em] ${c.ok ? "text-emerald-700" : "text-red-700"}`, c.ok ? "OK" : "No"), c.text);
      checks.append(li);
    }
    parts.push(el("p", "figure-label", "Checks"), checks);
    if (problems) {
      const alert = el("p", "text-sm font-semibold text-red-700", problems);
      alert.setAttribute("role", "alert");
      parts.push(alert);
    }

    const buttons = el("div", "mt-2 flex justify-end gap-3");
    const cancel = el("button", "btn-quiet", "Don't send");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const send = el("button", "btn", account?.paper ? "Send to paper account" : "Send order");
    send.type = "button";
    send.disabled = !p.checks.every((c) => c.ok) || p.status !== "proposed";
    send.addEventListener("click", async () => {
      send.disabled = true;
      cancel.disabled = true;
      send.textContent = "Sending…";
      const result = await window.api.trading.confirm(p.id);
      cancel.disabled = false;
      if (result.ok) {
        dialog.close();
        onDone(result);
        return;
      }
      const fresh = (await window.api.trading.get()).proposals.find((x) => x.id === p.id) ?? p;
      fill(fresh, trading, [result.error, ...(result.problems ?? [])].join(" "));
    });
    buttons.append(cancel, send);
    parts.push(buttons);

    body.replaceChildren(...parts);
    cancel.focus();
  }

  return {
    open(p, trading, done = () => {}) {
      if (!dialog) build();
      current = p.id;
      onDone = done;
      fill(p, trading);
      dialog.showModal();
      dialog.querySelector(".btn-quiet").focus();
    },
    get openId() {
      return current;
    },
  };
})();

/** Actions shared by every page that shows tickets. */
function ticketActions(getTrading) {
  return {
    review: (p) => ticketDialog.open(p, getTrading()),
    decline: (p) => window.api.trading.decline(p.id),
    cancel: (p) => window.api.trading.cancel(p.id),
  };
}
