import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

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
