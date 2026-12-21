/**
 * The in-app assistant: Claude answers questions about the watchlist and the
 * IBKR account through read-only tools. It runs in the main process; the
 * window only sees text and progress events. Claude can propose an order
 * (propose_order), but nothing here can send one: only the user's click on
 * the ticket does, through ProposalBook.confirm().
 */
import Anthropic from "@anthropic-ai/sdk";
import { RANGE_IDS } from "./history.mjs";
import { SCANS, DISCOVER_MARKETS } from "./scanner.mjs";

export const MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
];
export const DEFAULT_MODEL = "claude-opus-5-5";
// Opus 5.5 and Sonnet 5.5 can hand a declined request to a fallback model.
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

const MAX_TURNS = 12; // model calls per question, so a confused loop can't run up a bill
const MAX_RETRIES = 2; // re-tries of one turn whose stream broke off

const SYSTEM = `You are the assistant inside Finance App, a desktop app that shows a stock watchlist and an Interactive Brokers (IBKR) account. You answer the user's questions about their watchlist, positions, orders, trades and the markets, using the tools to look up current data.

How to work:
- Look data up with the tools rather than guessing; numbers change by the second. Say which figures are delayed or closing prices when the data marks them so.
- Amounts keep their currency. Don't add amounts in different currencies unless the data gives a rate or a base-currency total.
- You can't send orders. You can propose one with propose_order when the user asks you to buy or sell something; the app then shows the user an order ticket, checks it against their limits, and only the user can send it. Trading is on a paper account only.
- Propose an order only when the user asked for a trade. One proposal per request unless they asked for several. Use a limit price close to the current price, and say in the reason why the order fits what the user asked.
- After proposing, tell the user to review the ticket and click Send if it's right. Never say an order was placed, filled or cancelled unless get_order_proposals shows it.
- If a proposal is refused by the checks, explain which check failed; don't try to get around a limit.
- You can explain, compare and point out risks such as concentration, but don't push the user to buy or sell. Make clear that it isn't financial advice when a question asks what to do with their money.
- Write for a desktop chat panel: short paragraphs, plain words, tables only when comparing several stocks. No headings for short answers.`;

const noInput = { type: "object", properties: {}, required: [], additionalProperties: false };

/** Tool definitions in the order the API sees them; keep it fixed so the prompt cache holds. */
export const TOOLS = [
  {
    name: "get_watchlist",
    description:
      "The user's watchlist: each stock's last price, currency, change today, whether the price is delayed or a closing price, bid/ask, day and 52-week range, company, dividends and any alert set.",
    input_schema: noInput,
  },
  {
    name: "get_portfolio",
    description:
      "The IBKR account: net liquidation, cash per currency, buying power, today's P/L, each position with quantity, cost, price, market value and unrealized P/L, totals per currency and in the base currency, and allocation by currency, industry and largest holdings.",
    input_schema: noInput,
  },
  {
    name: "get_orders_and_trades",
    description: "Open orders (working or waiting) and recent trades with prices, commissions and realized P/L. IBKR only gives apps the latest trades, not the full history.",
    input_schema: noInput,
  },
  {
    name: "get_account_history",
    description: "The account's daily value as recorded by this app while it ran (IBKR's API has no history of it). May be short or have gaps.",
    input_schema: {
      type: "object",
      properties: { range: { type: "string", enum: ["1M", "6M", "1Y", "All"], description: "How far back." } },
      required: ["range"],
      additionalProperties: false,
    },
  },
  {
    name: "get_price_history",
    description: "Price history of a stock on the watchlist: first and last price, change, high and low over the range, and a sample of closing prices.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: 'Symbol exactly as on the watchlist, e.g. "AAPL" or "SIX:NESN".' },
        range: { type: "string", enum: RANGE_IDS, description: "1D, 1W, 1M, 6M, 1Y or 5Y." },
      },
      required: ["symbol", "range"],
      additionalProperties: false,
    },
  },
  {
    name: "search_symbols",
    description: "Find stocks by ticker or company name on IBKR. Returns symbols in the app's format and whether each is on the watchlist.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Ticker or company name, at most 40 characters." } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "scan_market",
    description: "Today's top gainers, top losers or most active stocks in one market, from IBKR's market scanner. Prices may be delayed.",
    input_schema: {
      type: "object",
      properties: {
        list: { type: "string", enum: Object.keys(SCANS) },
        market: { type: "string", enum: DISCOVER_MARKETS.map((m) => m.key), description: "US, SIX (Zurich), LSE (London), XETRA (Frankfurt) or TSE (Tokyo)." },
      },
      required: ["list", "market"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_order",
    description:
      "Propose a limit order for the user to review. Nothing is sent: the app shows a ticket, checks it (paper account, the user's value limits, price near the market, no short selling, stock on the watchlist or in the portfolio) and the user decides. Returns the proposal or the checks that failed.",
    input_schema: {
      type: "object",
      properties: {
        symbol: { type: "string", description: 'Symbol as on the watchlist, e.g. "AAPL" or "SIX:NESN".' },
        side: { type: "string", enum: ["buy", "sell"] },
        quantity: { type: "integer", description: "Whole number of shares." },
        limit_price: { type: "number", description: "Limit price in the stock's currency." },
        time_in_force: { type: "string", enum: ["DAY", "GTC"], description: "DAY ends at the close; GTC stays until filled or cancelled." },
        reason: { type: "string", description: "One or two sentences on why this order matches what the user asked." },
      },
      required: ["symbol", "side", "quantity", "limit_price", "time_in_force", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "get_order_proposals",
    description: "Recent order proposals and what happened to them: waiting for the user, declined, expired, working, filled, cancelled or failed. Also the user's trading limits.",
    input_schema: noInput,
  },
// Inputs stream as they're written; checkInput validates them before a tool runs.
].map((tool) => ({ ...tool, eager_input_streaming: true }));

/** Checks a tool input against the simple schemas above; returns an error or null. */
export function checkInput(name, input) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return `Unknown tool ${name}.`;
  if (!input || typeof input !== "object" || Array.isArray(input)) return "The input must be an object.";
  const { properties, required } = tool.input_schema;
  for (const key of required) if (!(key in input)) return `Missing ${key}.`;
  for (const [key, value] of Object.entries(input)) {
    const prop = properties[key];
    if (!prop) return `Unknown field ${key}.`;
    const type = prop.type ?? "string";
    if (type === "integer" ? !Number.isInteger(value) : type === "number" ? !Number.isFinite(value) : typeof value !== type) {
      return `${key} must be ${type === "integer" ? "a whole number" : `a ${type}`}.`;
    }
    if (prop.enum && !prop.enum.includes(value)) return `${key} must be one of ${prop.enum.join(", ")}.`;
  }
  return null;
}

const round = (v, digits = 4) => (Number.isFinite(v) ? Math.round(v * 10 ** digits) / 10 ** digits : null);
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/** At most `count` items, evenly spread, always keeping the last. */
function sample(items, count) {
  if (items.length <= count) return items;
  const step = (items.length - 1) / (count - 1);
  return Array.from({ length: count }, (_, i) => items[Math.round(i * step)]);
}

function watchlistView(stocks) {
  return stocks.map((s) => ({
    symbol: s.symbol,
    company: s.details?.company?.name ?? null,
    industry: s.details?.company?.industry ?? null,
    price: round(s.price),
    currency: s.currency,
    changeTodayPct: round(s.dayChange, 2),
    previousClose: round(s.prevClose),
    priceKind: s.price === null ? "none yet" : s.isClose ? "closing price" : s.delayed ? "delayed" : "live",
    updatedAt: iso(s.updatedAt),
    bid: round(s.details?.bid), ask: round(s.details?.ask),
    dayHigh: round(s.details?.dayHigh), dayLow: round(s.details?.dayLow),
    high52: round(s.details?.high52), low52: round(s.details?.low52),
    dividends: s.details?.dividends
      ? { past12Months: s.details.dividends.past12, next12Months: s.details.dividends.next12, nextDate: iso(s.details.dividends.nextDate) }
      : null,
    alert: s.alert,
    error: s.error,
  }));
}

function portfolioView(p) {
  if (!p.supported) return { error: "Positions need the Interactive Brokers connection." };
  if (!p.loaded) return { error: "The account is still loading. Try again in a moment." };
  const accounts = (p.accounts ?? []).map((a) => {
    const { rates, ...rest } = a;
    return rest;
  });
  return {
    demo: p.demo,
    accounts,
    positions: p.positions.map((x) => ({
      account: x.account, symbol: x.symbol, name: x.name ?? null, type: x.secType, currency: x.currency,
      quantity: x.quantity, averageCost: round(x.avgCost), price: round(x.price), marketValue: round(x.marketValue, 2),
      unrealizedPnL: round(x.pnl, 2), unrealizedPct: round(x.pnlPct, 2), todayPnL: round(x.dayPnL, 2),
      todayPnLInBaseCurrency: x.dayInBase ?? false, industry: x.industry ?? null,
    })),
    totalsPerCurrency: p.totals,
    totalInBaseCurrency: p.baseTotal,
    allocation: p.allocation,
  };
}

/** Runs one tool against the app's data. Results are plain JSON-able objects. */
export async function runTool(name, input, manager) {
  switch (name) {
    case "get_watchlist":
      return { stocks: watchlistView(manager.getStocks()) };
    case "get_portfolio":
      return portfolioView(manager.getPortfolio());
    case "get_orders_and_trades": {
      const { activity } = manager.getPortfolio();
      if (!activity?.supported) return { error: "Orders and trades need the Interactive Brokers connection." };
      return {
        openOrders: activity.orders.map(({ key, ...o }) => o),
        recentTrades: activity.trades.map(({ key, time, ...t }) => ({ time: iso(time), ...t })),
      };
    }
    case "get_account_history": {
      const { accountHistory } = manager.getPortfolio();
      const entries = accountHistory?.entries ?? [];
      const days = { "1M": 31, "6M": 183, "1Y": 366, All: null }[input.range];
      const from = days === null || !entries.length ? null : new Date(`${entries.at(-1).day}T12:00:00Z`).getTime() - days * 86_400_000;
      const kept = from === null ? entries : entries.filter((e) => new Date(`${e.day}T12:00:00Z`).getTime() >= from);
      return { currency: accountHistory?.currency ?? null, days: sample(kept, 90).map((e) => ({ day: e.day, value: round(e.value, 2) })) };
    }
    case "get_price_history": {
      const result = await manager.getHistory(input.symbol, input.range);
      if (!result.ok) return { error: result.error };
      const bars = result.bars.filter((b) => Number.isFinite(b.c));
      if (!bars.length) return { error: "No prices for that range." };
      const first = bars[0].c;
      const last = bars.at(-1).c;
      return {
        symbol: input.symbol, range: input.range, currency: result.currency,
        from: iso(bars[0].t), to: iso(bars.at(-1).t), first: round(first), last: round(last),
        changePct: round(((last - first) / first) * 100, 2),
        high: round(Math.max(...bars.map((b) => b.h ?? b.c))), low: round(Math.min(...bars.map((b) => b.l ?? b.c))),
        closes: sample(bars, 40).map((b) => [iso(b.t), round(b.c)]),
      };
    }
    case "search_symbols": {
      const result = await manager.searchSymbols(input.query);
      return result.ok ? { results: result.results } : { error: result.error };
    }
    case "scan_market": {
      const result = await manager.scanMarket(input.list, input.market);
      return result.ok ? { scannedAt: iso(result.at), results: result.results } : { error: result.error };
    }
    case "propose_order": {
      const result = await manager.proposeOrder(
        { kind: "assistant", name: "Claude" },
        { symbol: input.symbol, side: input.side, quantity: input.quantity, limitPrice: input.limit_price, tif: input.time_in_force, reason: input.reason }
      );
      if (!result.ok) return { error: result.error, failedChecks: result.problems ?? [] };
      const p = result.proposal;
      return {
        proposalId: p.id,
        status: "Waiting for the user. Nothing has been sent; the user must review the ticket and click Send.",
        order: { symbol: p.symbol, side: p.side, quantity: p.quantity, limitPrice: p.limitPrice, timeInForce: p.tif, currency: p.currency, value: round(p.value, 2) },
        expiresInMinutes: 15,
      };
    }
    case "get_order_proposals": {
      const t = manager.getTrading();
      return {
        account: t.account,
        limits: t.limits,
        sentTodayInBaseCurrency: round(t.sentToday, 2),
        proposals: t.proposals.slice(0, 15).map((p) => ({
          id: p.id, symbol: p.symbol, side: p.side, quantity: p.quantity, limitPrice: p.limitPrice, timeInForce: p.tif,
          status: p.status, filled: p.filled, averageFillPrice: p.avgPrice, proposedAt: iso(p.createdAt), proposedBy: p.source.name,
          lastNote: p.history.at(-1)?.note ?? null,
        })),
      };
    }
    default:
      return { error: `Unknown tool ${name}.` };
  }
}

/** Words for the window while a tool runs. */
export const TOOL_LABELS = {
  get_watchlist: "Reading your watchlist",
  get_portfolio: "Reading your portfolio",
  get_orders_and_trades: "Reading orders and trades",
  get_account_history: "Reading account history",
  get_price_history: "Loading price history",
  search_symbols: "Searching IBKR",
  scan_market: "Scanning the market",
  propose_order: "Preparing an order ticket",
  get_order_proposals: "Checking order tickets",
};

/** A user-facing sentence for an error from the API or the network. */
export function describeError(error) {
  if (error instanceof Anthropic.AuthenticationError) return "Anthropic didn't accept the API key. Check it in Settings.";
  if (error instanceof Anthropic.PermissionDeniedError) return "This API key isn't allowed to use that model.";
  if (error instanceof Anthropic.NotFoundError) return "That model isn't available to this API key. Choose another in Settings.";
  if (error instanceof Anthropic.RateLimitError) return "Too many requests right now. Wait a moment and try again.";
  if (error instanceof Anthropic.BadRequestError) {
    return /credit balance/i.test(error.message) ? "The Anthropic account has no credits left." : `Anthropic rejected the request: ${error.message}`;
  }
  if (error instanceof Anthropic.InternalServerError) return "Anthropic had a problem. Try again in a moment.";
  if (error instanceof Anthropic.APIConnectionError) return "Can't reach Anthropic. Check the internet connection.";
  return error?.message || "Something went wrong.";
}

/**
 * One conversation. `messages` is only ever appended to; a question that
 * fails or is stopped is rolled back whole, so the next request starts from
 * the last complete exchange.
 */
export class Assistant {
  /**
   * @param {{ client: Anthropic, manager: object, model?: string, today?: () => string }} options
   */
  constructor({ client, manager, model = DEFAULT_MODEL, today = () => new Date().toDateString() }) {
    this.client = client;
    this.manager = manager;
    this.model = model;
    this.today = today;
    this.messages = [];
    this.busy = false;
    this.controller = null;
  }

  reset() {
    this.stop();
    this.messages = [];
  }

  stop() {
    this.controller?.abort();
  }

  #request() {
    const params = {
      model: this.model,
      max_tokens: 16000,
      // The instructions and tools never change; the date changes once a day.
      system: [{ type: "text", text: SYSTEM }, { type: "text", text: `Today is ${this.today()}.` }],
      tools: TOOLS,
      messages: this.messages,
      cache_control: { type: "ephemeral" },
      output_config: { effort: "medium" },
    };
    if (FALLBACK_MODELS.has(this.model)) {
      params.betas = ["server-side-fallback-2026-07-01"];
      params.fallbacks = "default";
    }
    return params;
  }

  /**
   * Answers one question, calling `onEvent` with { type: "turn" } as each
   * model call starts, { type: "text", delta }, { type: "tool", name, label },
   * { type: "retry" } when a turn's text should be dropped and is re-sent,
   * and finally { type: "done", stopped? } or { type: "error", message }.
   */
  async ask(question, onEvent) {
    if (this.busy) return onEvent({ type: "error", message: "Wait for the current answer to finish." });
    const text = String(question ?? "").trim();
    if (!text) return;
    this.busy = true;
    this.controller = new AbortController();
    const start = this.messages.length;
    this.messages.push({ role: "user", content: text });
    try {
      await this.#loop(onEvent, this.controller.signal);
      onEvent({ type: "done" });
    } catch (error) {
      this.messages.length = start;
      if (this.controller.signal.aborted || error instanceof Anthropic.APIUserAbortError) onEvent({ type: "done", stopped: true });
      else onEvent({ type: "error", message: describeError(error) });
    } finally {
      this.busy = false;
      this.controller = null;
    }
  }

  async #loop(onEvent, signal) {
    for (let turn = 0, retries = 0; turn < MAX_TURNS; turn++) {
      onEvent({ type: "turn" });
      const stream = this.client.beta.messages.stream(this.#request(), { signal });
      stream.on("text", (delta) => onEvent({ type: "text", delta }));
      let message;
      try {
        message = await stream.finalMessage();
        retries = 0;
      } catch (error) {
        // API errors and a stop are final; a stream that broke off mid-way
        // (for example a tool input that couldn't be parsed) gets re-sent.
        if (error instanceof Anthropic.APIError || signal.aborted || retries++ >= MAX_RETRIES) throw error;
        onEvent({ type: "retry" });
        turn--;
        continue;
      }

      if (message.stop_reason === "refusal") {
        throw new Error("Claude declined to answer this. Try asking another way.");
      }
      const toolUses = message.content.filter((b) => b.type === "tool_use");
      if (message.stop_reason === "max_tokens" && toolUses.length) {
        throw new Error("The answer got too long. Try a narrower question.");
      }
      this.messages.push({ role: "assistant", content: message.content });
      if (message.stop_reason === "pause_turn") continue;
      if (message.stop_reason !== "tool_use" || !toolUses.length) return;

      const results = await Promise.all(
        toolUses.map(async (use) => {
          onEvent({ type: "tool", name: use.name, label: TOOL_LABELS[use.name] ?? "Looking something up" });
          const problem = checkInput(use.name, use.input);
          if (problem) return { type: "tool_result", tool_use_id: use.id, is_error: true, content: problem };
          try {
            const result = await runTool(use.name, use.input, this.manager);
            if (use.name === "propose_order" && result?.proposalId) onEvent({ type: "proposal", id: result.proposalId });
            return { type: "tool_result", tool_use_id: use.id, is_error: Boolean(result?.error), content: JSON.stringify(result) };
          } catch (error) {
            return { type: "tool_result", tool_use_id: use.id, is_error: true, content: error.message };
          }
        })
      );
      if (signal.aborted) throw new Anthropic.APIUserAbortError();
      // All results go back in one message, so Claude keeps making parallel calls.
      this.messages.push({ role: "user", content: results });
    }
    throw new Error("Claude needed too many steps for this question. Try a narrower one.");
  }
}
