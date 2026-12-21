import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { RANGES, RANGE_IDS, parseIbkrTime, cleanBars, summarize, demoBars } from "../src/history.mjs";

test("IBKR bar times: epoch seconds and yyyyMMdd", () => {
  assert.equal(parseIbkrTime("1766325600"), 1766325600000);
  assert.equal(parseIbkrTime("20261218"), Date.UTC(2026, 11, 18, 12));
  assert.equal(parseIbkrTime("finished-x-y"), null);
});

test("bars are sorted, deduplicated and invalid ones dropped", () => {
  const bars = cleanBars([
    { t: 3, o: 3, h: 3, l: 3, c: 3 },
    { t: 1, o: 1, h: 1, l: 1, c: 1 },
    { t: 3, o: 3, h: 4, l: 2, c: 3.5 },
    { t: null, o: 1, h: 1, l: 1, c: 1 },
    { t: 2, o: -1, h: -1, l: -1, c: 0 },
  ]);
  assert.deepEqual(bars.map((b) => b.t), [1, 3]);
  assert.equal(bars[1].c, 3.5);
});

test("summary uses the first open, last close and extremes", () => {
  const s = summarize([
    { t: 1, o: 100, h: 105, l: 99, c: 104 },
    { t: 2, o: 104, h: 112, l: 101, c: 110 },
  ]);
  assert.deepEqual(s, { first: 100, last: 110, high: 112, low: 99, change: 10, changePct: 10 });
  assert.equal(summarize([]), null);
});

test("every range has settings for each feed", () => {
  assert.deepEqual(RANGE_IDS, ["1D", "1W", "1M", "6M", "1Y", "5Y"]);
  for (const r of Object.values(RANGES)) {
    assert.equal(r.ibkr.length, 2);
    assert.equal(r.finnhub.length, 2);
    assert.ok(r.span > 0 && r.bars > 10 && r.cacheMs > 0);
  }
});

test("demo history ends at the live price and is the same each time", () => {
  const a = demoBars("AAPL", "1M", 230, 1_000_000_000_000);
  const b = demoBars("AAPL", "1M", 230, 1_000_000_000_000);
  assert.deepEqual(a, b);
  assert.equal(a.length, RANGES["1M"].bars);
  assert.equal(a.at(-1).c, 230);
  assert.ok(a.every((bar, i) => i === 0 || bar.t > a[i - 1].t));
  const spanDays = (a.at(-1).t - a[0].t) / 86_400_000;
  assert.ok(spanDays > 28 && spanDays < 31, `1M demo spans about a month, got ${spanDays}`);
  assert.ok(a.every((bar) => bar.h >= Math.max(bar.o, bar.c) && bar.l <= Math.min(bar.o, bar.c)));
});

// renderer/chartmath.js is a plain browser script; run it in a sandbox.
const context = {};
vm.runInNewContext(
  readFileSync(new URL("../renderer/chartmath.js", import.meta.url), "utf8") + "\nthis.api = { niceTicks, axisLabel };",
  context
);
const { niceTicks, axisLabel } = context.api;

test("axis ticks are round numbers inside the range", () => {
  assert.deepEqual([...niceTicks(227.3, 236.1, 5)], [228, 230, 232, 234, 236]);
  assert.deepEqual([...niceTicks(0.91, 1.04, 5)], [0.95, 1]); // step rounds up to 0.05
  assert.deepEqual([...niceTicks(5, 5)], [5]);
});

test("axis labels: years for 5Y, months with the year in January otherwise", () => {
  assert.equal(axisLabel(Date.UTC(2023, 5, 1, 12), "5Y"), "2023");
  assert.equal(axisLabel(Date.UTC(2026, 0, 15, 12), "1Y"), "2026");
  assert.notEqual(axisLabel(Date.UTC(2026, 7, 15, 12), "6M"), "2026");
});
