import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { Assistant, TOOLS, checkInput, runTool } from "../src/assistant.mjs";

/** A stand-in for client.beta.messages.stream: plays scripted turns. */
function fakeClient(turns) {
  const requests = [];
  return {
    requests,
    beta: {
      messages: {
        stream(params) {
          requests.push(structuredClone(params));
          const turn = turns.shift();
          const stream = new EventEmitter();
          stream.finalMessage = async () => {
            if (turn instanceof Error) throw turn;
            for (const b of turn.content) if (b.type === "text") stream.emit("text", b.text);
            return turn;
          };
          return stream;
        },
      },
    },
  };
}

const manager = {
  getStocks: () => [{ symbol: "AAPL", price: 231.5, currency: "USD", dayChange: 1.234, prevClose: 228.7, delayed: false, isClose: false, updatedAt: 0, details: { high52: 260, company: { name: "Apple Inc", industry: "Technology" } }, alert: null, error: null }],
  getPortfolio: () => ({ supported: true, loaded: true, accounts: [], positions: [], totals: [], activity: { supported: true, orders: [], trades: [] }, accountHistory: { currency: "USD", entries: [] } }),
  getHistory: async () => ({ ok: true, currency: "USD", bars: [{ t: 0, c: 100, h: 101, l: 99 }, { t: 86400000, c: 110, h: 112, l: 105 }] }),
  searchSymbols: async () => ({ ok: true, results: [] }),
  scanMarket: async () => ({ ok: false, error: "Discover needs Interactive Brokers." }),
};

test("a question with one tool call: request shape, events and history", async () => {
  const client = fakeClient([
    { stop_reason: "tool_use", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "t1", name: "get_watchlist", input: {} }] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "AAPL is up 1.23%." }] },
  ]);
  const assistant = new Assistant({ client, manager, today: () => "Mon Dec 21 2026" });
  const events = [];
  await assistant.ask("How is Apple doing?", (e) => events.push(e));

  assert.deepEqual(events.map((e) => e.type), ["turn", "text", "tool", "turn", "text", "done"]);
  const first = client.requests[0];
  assert.equal(first.model, "claude-opus-5-5");
  assert.deepEqual(first.cache_control, { type: "ephemeral" });
  assert.deepEqual(first.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(first.fallbacks, "default");
  assert.equal(first.output_config.effort, "medium");
  assert.ok(!("thinking" in first) && !("temperature" in first));
  assert.ok(first.tools.every((t) => t.eager_input_streaming === true));
  assert.deepEqual(first.tools.map((t) => t.name), TOOLS.map((t) => t.name));

  const second = client.requests[1].messages;
  assert.equal(second.length, 3);
  const result = second[2].content[0];
  assert.equal(result.tool_use_id, "t1");
  assert.equal(JSON.parse(result.content).stocks[0].company, "Apple Inc");
  assert.equal(assistant.messages.length, 4, "user, assistant, tool results, assistant");
});

test("API errors roll the question back and say what happened", async () => {
  const unauthorized = new Anthropic.AuthenticationError(401, { error: { message: "invalid x-api-key" } }, "invalid x-api-key", new Headers());
  const assistant = new Assistant({ client: fakeClient([unauthorized]), manager });
  const events = [];
  await assistant.ask("hi", (e) => events.push(e));
  assert.equal(events.at(-1).type, "error");
  assert.match(events.at(-1).message, /API key/);
  assert.equal(assistant.messages.length, 0);
});

test("a stream that breaks off is re-sent; refusals end the question", async () => {
  const assistant = new Assistant({
    client: fakeClient([new SyntaxError("Unexpected end of JSON"), { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }]),
    manager,
  });
  const events = [];
  await assistant.ask("hi", (e) => events.push(e));
  assert.deepEqual(events.map((e) => e.type), ["turn", "retry", "turn", "text", "done"]);

  const refusing = new Assistant({ client: fakeClient([{ stop_reason: "refusal", content: [] }]), manager });
  const out = [];
  await refusing.ask("hi", (e) => out.push(e));
  assert.equal(out.at(-1).type, "error");
  assert.equal(refusing.messages.length, 0);
});

test("tool inputs are checked before anything runs", async () => {
  assert.equal(checkInput("get_price_history", { symbol: "AAPL", range: "1Y" }), null);
  assert.match(checkInput("get_price_history", { symbol: "AAPL" }), /Missing range/);
  assert.match(checkInput("get_price_history", { symbol: "AAPL", range: "10Y" }), /must be one of/);
  assert.match(checkInput("place_order", {}), /Unknown tool/);
  assert.match(checkInput("get_watchlist", { x: "1" }), /Unknown field/);
  const history = await runTool("get_price_history", { symbol: "AAPL", range: "1M" }, manager);
  assert.equal(history.changePct, 10);
  assert.equal(history.high, 112);
});

test("Claude can only propose orders: no tool sends, confirms or cancels", () => {
  const names = TOOLS.map((t) => t.name);
  assert.ok(names.includes("propose_order"));
  for (const name of names) assert.doesNotMatch(name, /send|confirm|cancel|place|submit|execute/);
  const source = readFileSync(new URL("../src/assistant.mjs", import.meta.url), "utf8");
  for (const call of ["confirmProposal", "cancelProposal", "submitOrder", "placeOrder"]) {
    assert.ok(!source.includes(call), `${call} must not be reachable from the assistant`);
  }
});

test("propose_order passes the order to the proposal book as Claude", async () => {
  const calls = [];
  const m = { ...manager, proposeOrder: (source, input) => (calls.push([source, input]), { ok: true, proposal: { id: "p1", symbol: "AAPL", side: "buy", quantity: 2, limitPrice: 230, tif: "DAY", currency: "USD", value: 460 } }) };
  assert.equal(checkInput("propose_order", { symbol: "AAPL", side: "buy", quantity: 2.5, limit_price: 230, time_in_force: "DAY", reason: "x" }), "quantity must be a whole number.");
  const input = { symbol: "AAPL", side: "buy", quantity: 2, limit_price: 230, time_in_force: "DAY", reason: "Asked for 2 shares." };
  assert.equal(checkInput("propose_order", input), null);
  const result = await runTool("propose_order", input, m);
  assert.deepEqual(calls[0], [{ kind: "assistant", name: "Claude" }, { symbol: "AAPL", side: "buy", quantity: 2, limitPrice: 230, tif: "DAY", reason: "Asked for 2 shares." }]);
  assert.equal(result.proposalId, "p1");
  assert.match(result.status, /Nothing has been sent/);
});

test("stopping mid-answer rolls the question back quietly", async () => {
  const client = {
    beta: {
      messages: {
        stream(_params, { signal }) {
          const stream = new EventEmitter();
          stream.finalMessage = () =>
            new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Anthropic.APIUserAbortError())));
          return stream;
        },
      },
    },
  };
  const assistant = new Assistant({ client, manager });
  const events = [];
  const asked = assistant.ask("hi", (e) => events.push(e));
  setTimeout(() => assistant.stop(), 10);
  await asked;
  assert.deepEqual(events.at(-1), { type: "done", stopped: true });
  assert.equal(assistant.messages.length, 0);
  assert.equal(assistant.busy, false);
});
