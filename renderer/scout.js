// Options Scout on the Options page: a view on the stock in, priced
// candidate trades out, ranked and explained by Claude. A pick becomes an
// order ticket that goes through the same checks and confirmation as any other.

const scout = {
  form: document.getElementById("scout-form"),
  view: document.getElementById("scout-view"),
  horizon: document.getElementById("scout-horizon"),
  risk: document.getElementById("scout-risk"),
  currency: document.getElementById("scout-currency"),
  run: document.getElementById("scout-run"),
  results: document.getElementById("scout-results"),
};

const VERDICTS = {
  best: { label: "Best fit", cls: "border-fir bg-fir text-white" },
  good: { label: "Good", cls: "border-fir-300 bg-fir-100 text-fir" },
  okay: { label: "Okay", cls: "border-granite-300 bg-white text-granite-800" },
  avoid: { label: "Avoid", cls: "border-red-300 bg-red-50 text-red-800" },
};

let scoutTrading = null;
let topCandidate = null;
const money0 = (v, c) => `${Math.round(v).toLocaleString()} ${c}`;
const pressed = (group) => group.querySelector('[aria-pressed="true"]').dataset;

for (const group of [scout.view, scout.horizon]) {
  group.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    for (const b of group.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === button));
  });
}

function scoutEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function fact(label, value) {
  const div = scoutEl("div");
  div.append(scoutEl("dt", "figure-label", label), scoutEl("dd", "mt-0.5 font-display text-[15px] font-semibold tabular-nums text-granite-900", value));
  return div;
}

function legsText(c) {
  return c.legs.map((l) => `${l.action === "buy" ? "Buy" : "Sell"} ${strikeText(l.strike)} ${l.right === "C" ? "call" : "put"}`).join(" · ");
}

function candidateCard(c, pick) {
  const card = scoutEl("article", "rounded-plate border border-granite-200 bg-white p-4");
  const head = scoutEl("div", "flex flex-wrap items-center gap-x-3 gap-y-2");
  if (pick) {
    const v = VERDICTS[pick.verdict] ?? VERDICTS.okay;
    head.append(scoutEl("span", `pill border ${v.cls}`, v.label));
  }
  head.append(
    scoutEl("h3", "font-display text-lg font-semibold text-granite-900", `${c.label}, ${c.contracts} × ${c.symbol}`),
    scoutEl("span", "font-display text-[15px] font-medium text-granite-700", `${legsText(c)} · ${expiryLabel(c.expiry)}`)
  );
  card.append(head);

  const credit = c.kind === "credit";
  const facts = scoutEl("dl", "mt-3 grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3 lg:grid-cols-6");
  facts.append(
    fact(credit ? "You receive" : "You pay", `${money0(Math.abs(c.total.cost), c.currency)}`),
    fact("Most you lose", c.strategy === "covered_call" ? "Gains above strike" : money0(c.total.maxLoss, c.currency)),
    fact("Most you gain", c.total.maxGain === null ? "Unlimited" : money0(c.total.maxGain, c.currency)),
    fact("Breakeven", price2.format(c.breakeven)),
    fact("Chance of profit", `${Math.round(c.pop * 100)}%`),
    fact("Spread · open int.", `${Math.round(c.worstSpreadPct)}% · ${whole.format(c.minOpenInterest)}`)
  );
  card.append(facts);
  if (c.cashNeeded) card.append(scoutEl("p", "mt-2 text-sm text-granite-600", `Sets aside ${money0(c.cashNeeded * c.contracts, c.currency)} in case you have to buy the shares.`));

  if (pick) {
    card.append(scoutEl("p", "mt-3 max-w-prose text-[15px] text-granite-800", pick.why));
    const risk = scoutEl("p", "mt-1 max-w-prose text-sm text-granite-600");
    risk.append(scoutEl("span", "font-semibold text-granite-800", "Risk: "), pick.risk);
    card.append(risk);
  }

  const actions = scoutEl("div", "mt-3 flex flex-wrap items-center gap-3");
  // One primary action: the top pick, or the app's best when Claude didn't rank.
  const primary = pick ? pick.verdict === "best" : c === topCandidate;
  const make = scoutEl("button", primary ? "btn" : "btn-quiet", "Make order ticket");
  make.type = "button";
  const note = scoutEl("p", "text-sm");
  note.setAttribute("role", "status");
  make.addEventListener("click", async () => {
    make.disabled = true;
    note.textContent = "Checking against the live chain…";
    note.className = "text-sm text-granite-600";
    const result = await window.api.proposeScoutPick(c.id);
    if (result.ok) {
      note.textContent = "";
      scoutTrading = await window.api.trading.get();
      ticketDialog.open(result.proposal, scoutTrading);
    } else {
      note.textContent = [result.error, ...(result.problems ?? [])].join(" ");
      note.className = "text-sm text-red-700";
    }
    make.disabled = false;
  });
  actions.append(make, note);
  card.append(actions);
  return card;
}

function renderScout(result) {
  const parts = [];
  const ctx = result.context;
  const look = {
    expensive: "Options look expensive: implied volatility is well above how much the stock has actually moved. That favours selling premium or spreads.",
    cheap: "Options look cheap against how much the stock has moved. That favours buying them.",
    "fairly priced": "Options look fairly priced against how much the stock has moved.",
    unknown: "",
  }[ctx.optionsLook];
  const context = scoutEl("p", "text-sm text-granite-700");
  context.textContent = [
    ctx.expectedMove ? `The options price in a move of about ±${price2.format(ctx.expectedMove)} ${ctx.currency} by then.` : "",
    look,
    ctx.sharesHeld ? `You hold ${ctx.sharesHeld} shares.` : "",
    result.capped ?? "",
  ].filter(Boolean).join(" ");
  parts.push(context);

  if (!result.candidates.length) {
    parts.push(scoutEl("p", "mt-3 font-semibold text-granite-900", "No trade fits that view and budget with liquid contracts. Try a larger budget or a longer time frame."));
    scout.results.replaceChildren(...parts);
    return;
  }

  const picks = new Map((result.ranking?.picks ?? []).map((p, i) => [p.id, { ...p, order: i }]));
  if (result.ranking) {
    const summary = scoutEl("div", "mt-3 rounded-plate border border-granite-200 bg-granite-50 px-4 py-3");
    summary.append(scoutEl("p", "figure-label", "Claude's read"), scoutEl("p", "mt-1 max-w-prose text-[15px] text-granite-900", result.ranking.summary));
    parts.push(summary);
  } else if (result.rankError) {
    parts.push(scoutEl("p", "mt-3 text-sm text-granite-600", `${result.rankError} Below, the app's own ranking.`));
  }

  topCandidate = result.candidates[0];
  const ordered = [...result.candidates].sort((a, b) => (picks.get(a.id)?.order ?? 99) - (picks.get(b.id)?.order ?? 99));
  const list = scoutEl("div", "mt-4 flex flex-col gap-3");
  list.append(...ordered.map((c) => candidateCard(c, picks.get(c.id))));
  parts.push(list);
  parts.push(scoutEl("p", "mt-3 text-xs text-granite-600", "Chance of profit is estimated from implied volatility; real outcomes differ. Prices use the bid/ask midpoint. Not financial advice."));
  scout.results.replaceChildren(...parts);
}

scout.form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const symbol = els.symbol.value.trim().toUpperCase();
  if (!symbol) {
    els.symbol.focus();
    return;
  }
  scout.run.disabled = true;
  scout.results.classList.remove("hidden");
  scout.results.setAttribute("aria-busy", "true");
  scout.results.replaceChildren(scoutEl("p", "text-sm text-granite-600", `Pricing ${symbol} trades, then asking Claude… this takes up to half a minute.`));
  const result = await window.api.scoutOptions({
    symbol,
    view: pressed(scout.view).view,
    horizon: pressed(scout.horizon).horizon,
    maxRisk: Number(scout.risk.value),
  });
  scout.run.disabled = false;
  scout.results.setAttribute("aria-busy", "false");
  if (!result.ok) {
    scout.results.replaceChildren(scoutEl("p", "text-sm font-semibold text-red-700", result.error));
    return;
  }
  renderScout(result);
});

window.api.trading.get().then((t) => {
  scoutTrading = t;
  if (t.account?.currency) scout.currency.textContent = t.account.currency;
});
window.api.trading.onUpdate((t) => {
  scoutTrading = t;
});
