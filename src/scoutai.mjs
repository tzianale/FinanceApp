/**
 * Claude's part of the Options Scout: compare the app's candidates and
 * explain them. Claude gets the numbers and must answer in a fixed shape
 * that refers to candidates by id; it can't add trades or change figures.
 */
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";

const SYSTEM = `You help a private investor choose between option trades in a desktop app connected to an Interactive Brokers paper account.

The app has already built and priced the candidates from the live option chain. Every number you get (cost, maximum loss and gain, breakeven, probability of profit, spreads, open interest) was calculated by the app; use them as given and don't invent others.

Judge the candidates against the user's view, time frame and risk budget. Weigh: probability of profit against reward, how far the stock must move to break even compared with its expected move, liquidity (wide spreads and low open interest cost money), time decay, and whether options look expensive or cheap (implied against historical volatility). Prefer defined, modest risk.

Write plainly for someone who knows stocks but may be new to options. Keep each explanation to two or three sentences. Rank every candidate. Mark one "best" at most; mark a candidate "avoid" if it doesn't fit the view or budget well. This isn't financial advice, and the summary should not promise outcomes.`;

/** Answers in this shape; ids are limited to the candidates given. */
function schemaFor(ids) {
  return {
    type: "object",
    properties: {
      summary: { type: "string", description: "Two to four sentences: what fits this view best and why, and the main risk." },
      picks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", enum: ids },
            verdict: { type: "string", enum: ["best", "good", "okay", "avoid"] },
            why: { type: "string" },
            risk: { type: "string", description: "The main way this trade loses money." },
          },
          required: ["id", "verdict", "why", "risk"],
          additionalProperties: false,
        },
      },
    },
    required: ["summary", "picks"],
    additionalProperties: false,
  };
}

/** What Claude sees about each candidate: the app's figures, nothing more. */
function describe(c) {
  return {
    id: c.id,
    strategy: c.label,
    expiry: c.expiry,
    daysToExpiry: c.days,
    legs: c.legs.map((l) => `${l.action} ${l.strike} ${l.right === "C" ? "call" : "put"} (bid ${l.bid}, ask ${l.ask})`),
    contracts: c.contracts,
    pricePerShare: `${c.kind} ${c.net}`,
    totalCost: c.total.cost,
    maxLoss: c.strategy === "covered_call" ? "none beyond the shares already held; gains above the strike are given up" : c.total.maxLoss,
    maxGain: c.total.maxGain === null ? "unlimited" : c.total.maxGain,
    breakeven: c.breakeven,
    probabilityOfProfit: c.pop,
    worstBidAskSpreadPct: c.worstSpreadPct,
    lowestOpenInterest: c.minOpenInterest,
    cashToSetAside: c.cashNeeded ? c.cashNeeded * c.contracts : undefined,
  };
}

/**
 * @param {Anthropic} client
 * @param {string} model
 * @param {object} scout result of StockManager.scoutOptions()
 * @returns {Promise<{ summary, picks }>}
 */
export async function rankCandidates(client, model, scout) {
  const ids = scout.candidates.map((c) => c.id);
  const params = {
    model,
    max_tokens: 8000,
    system: SYSTEM,
    output_config: { effort: "medium", format: betaJSONSchemaOutputFormat(schemaFor(ids)) },
    messages: [
      {
        role: "user",
        content: JSON.stringify({ request: scout.request, market: scout.context, candidates: scout.candidates.map(describe) }, null, 1),
      },
    ],
  };
  if (model === "claude-opus-5-5" || model === "claude-sonnet-5-5") {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }
  const message = await client.beta.messages.parse(params);
  if (message.stop_reason === "refusal") throw new Error("Claude declined to rank these trades.");
  if (!message.parsed_output) throw new Error("Claude's answer couldn't be read. Try again.");
  // Keep only picks for real candidates, in Claude's order, once each.
  const seen = new Set();
  const picks = message.parsed_output.picks.filter((p) => ids.includes(p.id) && !seen.has(p.id) && seen.add(p.id));
  return { summary: message.parsed_output.summary, picks };
}
