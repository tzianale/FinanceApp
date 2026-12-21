/**
 * Claude as a DayTrader brain: one request per stock per decision, with
 * the answer held to a JSON schema.
 */
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";

const SYSTEM = `You are the decision maker of an intraday trading bot on an Interactive Brokers paper account. Each time you are called you get a snapshot of one stock: price, today's bars, indicators, the bot's position in it, its profit and loss today, how much time is left before the close, and your recent decisions. Answer with one decision: buy, sell or hold.

How to decide:
- Trade only clear setups; holding is the right answer most of the time. Every round trip costs the spread and commissions.
- Long only: sell only shares the bot holds, never short.
- Use limit prices within 0.3% of the current price so they fill. Buys at or slightly above the price, sells at or slightly below.
- Size buys within maxPositionValue minus what the bot already holds.
- Respect the trend and VWAP; cut losers early rather than averaging down.
- Be consistent with your recent decisions unless the picture changed.
- When little time is left before the close, don't open new positions.

The app enforces the risk limits whatever you answer, so keep to them rather than testing them. Give the reason in one or two plain sentences, citing the numbers that drove the decision.`;

const SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["buy", "sell", "hold"] },
    quantity: { type: "integer", description: "Shares; 0 for hold." },
    limit_price: { type: "number", description: "Limit price; 0 for hold." },
    reason: { type: "string" },
  },
  required: ["action", "quantity", "limit_price", "reason"],
  additionalProperties: false,
};

export function claudeBrain(client, model) {
  return {
    id: "claude",
    name: model.includes("haiku") ? "Claude Haiku" : model.includes("sonnet") ? "Claude Sonnet" : "Claude Opus",
    async decide(snapshot) {
      const params = {
        model,
        max_tokens: 4000,
        system: SYSTEM,
        output_config: { effort: "low", format: betaJSONSchemaOutputFormat(SCHEMA) },
        messages: [{ role: "user", content: JSON.stringify(snapshot) }],
      };
      if (model === "claude-opus-5-5" || model === "claude-sonnet-5-5") {
        params.betas = ["server-side-fallback-2026-07-01"];
        params.fallbacks = "default";
      }
      const message = await client.beta.messages.parse(params);
      if (message.stop_reason === "refusal") return { action: "hold", reason: "Claude declined to decide; holding." };
      if (!message.parsed_output) throw new Error("Claude's answer couldn't be read.");
      const d = message.parsed_output;
      return { action: d.action, quantity: d.quantity, limitPrice: d.limit_price, reason: d.reason };
    },
  };
}
