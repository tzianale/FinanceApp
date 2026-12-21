import { test } from "node:test";
import assert from "node:assert/strict";
import { blackScholes, normCdf, strikesNear, futureExpirations, timeToExpiry, chainSummary, mid, spreadPct } from "../src/options.mjs";
import DemoFeed from "../src/feeds/demo.mjs";

const close = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test("Black-Scholes matches known values and put-call parity", () => {
  close(normCdf(0), 0.5, 1e-7);
  close(normCdf(1.96), 0.975, 1e-4);
  // Hull's textbook example: S=42, K=40, r=10%, σ=20%, T=0.5 → call 4.76, put 0.81.
  close(blackScholes({ S: 42, K: 40, T: 0.5, sigma: 0.2, r: 0.1, right: "C" }).price, 4.76, 0.01);
  close(blackScholes({ S: 42, K: 40, T: 0.5, sigma: 0.2, r: 0.1, right: "P" }).price, 0.81, 0.01);
  const c = blackScholes({ S: 100, K: 105, T: 0.25, sigma: 0.3, r: 0.04, right: "C" });
  const p = blackScholes({ S: 100, K: 105, T: 0.25, sigma: 0.3, r: 0.04, right: "P" });
  close(c.price - p.price, 100 - 105 * Math.exp(-0.04 * 0.25), 1e-6);
  close(c.delta - p.delta, 1, 1e-9);
  assert.deepEqual(blackScholes({ S: 100, K: 90, T: 0, sigma: 0.3, right: "C" }).price, 10);
});

test("strikes near the price, future expiries only", () => {
  const strikes = [50, 80, 90, 95, 100, 105, 110, 120, 150];
  assert.deepEqual(strikesNear(strikes, 101, 4, 0.2), [95, 100, 105, 110]);
  assert.deepEqual(strikesNear(strikes, 101, 20, 0.1), [95, 100, 105, 110]);
  const now = Date.UTC(2026, 11, 21, 12);
  assert.deepEqual(futureExpirations(["20270115", "20261218", "20261224", "20261224"], now), ["20261224", "20270115"]);
  assert.equal(timeToExpiry("20261224", now).days, 4);
});

test("chain summary: totals, put/call ratio, most active", () => {
  const s = chainSummary([
    { strike: 100, right: "C", volume: 500, openInterest: 2000 },
    { strike: 105, right: "C", volume: 1500, openInterest: 900 },
    { strike: 95, right: "P", volume: 1000, openInterest: null },
  ]);
  assert.equal(s.callVolume, 2000);
  assert.equal(s.putCallRatio, 0.5);
  assert.deepEqual(s.mostActive.map((c) => `${c.strike}${c.right}`), ["105C", "95P", "100C"]);
  assert.equal(mid({ bid: 1, ask: 1.2 }), 1.1);
  close(spreadPct({ bid: 1, ask: 1.2 }), 18.18, 0.01);
  assert.equal(mid({ bid: 0, ask: 0, last: 2 }), 2);
});

test("the demo chain has calls and puts around the price, priced consistently", async () => {
  const feed = new DemoFeed({}, ["AAPL"]);
  const chain = await feed.getOptionChain("AAPL");
  assert.equal(chain.contracts.length, 40);
  assert.ok(chain.expirations.length >= 8);
  assert.ok(!chain.expirations.some((e) => e.endsWith("1225")), "no Christmas expiry");
  for (const c of chain.contracts) {
    assert.ok(c.bid > 0 && c.ask > c.bid);
    assert.ok(c.right === "C" ? c.delta > 0 && c.delta < 1 : c.delta < 0 && c.delta > -1);
  }
  const later = await feed.getOptionChain("AAPL", chain.expirations[3]);
  assert.equal(later.expiry, chain.expirations[3]);
});
