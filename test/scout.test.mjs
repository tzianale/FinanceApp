import { test } from "node:test";
import assert from "node:assert/strict";
import { candidatesFor, shortlist, pickExpiries, probBeyond, scoutContext, isLiquid } from "../src/scout.mjs";
import DemoFeed from "../src/feeds/demo.mjs";

const NOW = Date.now();

async function demoChain(expiryIndex = 3) {
  const feed = new DemoFeed({}, ["AAPL"]);
  const first = await feed.getOptionChain("AAPL");
  return feed.getOptionChain("AAPL", first.expirations[expiryIndex]);
}

test("expiries around the horizon", () => {
  const day = (d) => new Date(NOW + d * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
  const exps = [day(0), day(5), day(12), day(33), day(61)];
  assert.deepEqual(pickExpiries(exps, 30, NOW), [exps[2], exps[3]]);
  assert.deepEqual(pickExpiries(exps, 3, NOW), [exps[1]], "expiries under 2 days are skipped");
});

test("probability helper is symmetric and sane", () => {
  const up = probBeyond(100, 100, 0.25, 0.3, true);
  const down = probBeyond(100, 100, 0.25, 0.3, false);
  assert.ok(Math.abs(up + down - 1) < 1e-9);
  assert.ok(probBeyond(100, 130, 0.1, 0.2, true) < 0.05);
});

test("bullish candidates fit the risk budget and have sound numbers", async () => {
  const chain = await demoChain();
  const list = candidatesFor(chain, { view: "up", maxRisk: 800, now: NOW });
  assert.ok(list.length > 0);
  const strategies = new Set(list.map((c) => c.strategy));
  assert.ok(strategies.has("long_call") && strategies.has("bull_call_spread"));
  assert.ok(!strategies.has("long_put") && !strategies.has("covered_call"), "only bullish, no covered call without shares");
  for (const c of list) {
    assert.ok(c.contracts >= 1);
    assert.ok(c.total.maxLoss <= 800 + 1e-6, `${c.id} within budget`);
    assert.ok(c.pop > 0 && c.pop < 1);
    if (c.strategy === "bull_call_spread") {
      const [buy, sell] = c.legs;
      assert.ok(buy.action === "buy" && sell.action === "sell" && sell.strike > buy.strike);
      assert.ok(Math.abs(c.maxLoss + c.maxGain - (sell.strike - buy.strike) * 100) < 1e-6, "loss + gain = width");
      assert.ok(Math.abs(c.breakeven - (buy.strike + c.net)) <= 0.011, "breakeven = strike + debit");
    }
    if (c.strategy === "long_call") assert.equal(c.maxGain, null);
  }
  for (const c of chain.contracts.filter((x) => !isLiquid(x))) {
    assert.ok(!list.some((cand) => cand.legs.some((l) => l.strike === c.strike && l.right === c.right)), "illiquid contracts are never used");
  }
});

test("bearish and sideways views; covered calls need 100 shares", async () => {
  const chain = await demoChain();
  const bear = candidatesFor(chain, { view: "down", maxRisk: 1000, now: NOW });
  assert.ok(bear.length && bear.every((c) => ["long_put", "bear_put_spread"].includes(c.strategy)));
  const flat = candidatesFor(chain, { view: "sideways", maxRisk: 30_000, sharesHeld: 250, now: NOW });
  const cc = flat.filter((c) => c.strategy === "covered_call");
  assert.ok(cc.length && cc.every((c) => c.contracts === 2 && c.legs[0].action === "sell" && c.legs[0].right === "C"));
  assert.ok(flat.some((c) => c.strategy === "cash_secured_put"));
  assert.equal(candidatesFor(chain, { view: "up", maxRisk: 1, now: NOW }).length, 0, "nothing fits a tiny budget");
});

test("shortlist: at most two per strategy, best first; context", async () => {
  const chain = await demoChain();
  const list = shortlist([chain], { view: "up", maxRisk: 2000, now: NOW }, 6);
  assert.ok(list.length <= 6);
  const counts = {};
  for (const c of list) counts[c.strategy] = (counts[c.strategy] ?? 0) + 1;
  assert.ok(Object.values(counts).every((n) => n <= 2));
  assert.deepEqual(list.map((c) => c.score), [...list.map((c) => c.score)].sort((a, b) => b - a));
  const ctx = scoutContext(chain, 30);
  assert.equal(ctx.optionsLook, "fairly priced");
  assert.ok(ctx.expectedMove > 0);
});

test("Claude's ranking: only real candidates, once each; refusals and unreadable answers are errors", async () => {
  const { rankCandidates } = await import("../src/scoutai.mjs");
  const chain = await demoChain();
  const scoutResult = { request: { symbol: "AAPL", view: "up", horizon: "1M", maxRisk: 1000 }, context: scoutContext(chain, 30), candidates: shortlist([chain], { view: "up", maxRisk: 1000, now: NOW }) };
  const ids = scoutResult.candidates.map((c) => c.id);
  let sent;
  const client = (reply) => ({ beta: { messages: { parse: async (params) => ((sent = params), reply) } } });
  const ranking = await rankCandidates(client({ stop_reason: "end_turn", parsed_output: { summary: "s", picks: [
    { id: ids[1], verdict: "best", why: "w", risk: "r" }, { id: "made-up", verdict: "good", why: "w", risk: "r" }, { id: ids[1], verdict: "okay", why: "w", risk: "r" },
  ] } }), "claude-opus-5-5", scoutResult);
  assert.deepEqual(ranking.picks.map((p) => p.id), [ids[1]]);
  assert.deepEqual(sent.output_config.format.schema.properties.picks.items.properties.id.enum, ids, "the schema limits ids to the candidates");
  assert.deepEqual(sent.fallbacks, "default");
  const content = JSON.parse(sent.messages[0].content);
  assert.equal(content.candidates.length, ids.length);
  await assert.rejects(rankCandidates(client({ stop_reason: "refusal", parsed_output: null }), "claude-haiku-5-5", scoutResult), /declined/);
  assert.equal(sent.fallbacks, undefined, "Haiku has no server-side fallback");
  await assert.rejects(rankCandidates(client({ stop_reason: "end_turn", parsed_output: null }), "claude-opus-5-5", scoutResult), /couldn't be read/);
});
