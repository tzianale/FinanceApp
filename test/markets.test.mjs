import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// markets.js is a plain browser script; run it in a sandbox to reach its functions.
const context = {};
vm.runInNewContext(
  readFileSync(new URL("../renderer/markets.js", import.meta.url), "utf8") + "\nthis.api = { MARKETS, marketState };",
  context
);
const { MARKETS, marketState } = context.api;
const nyse = MARKETS.find((m) => m.zone === "America/New_York");
const six = MARKETS.find((m) => m.zone === "Europe/Zurich");

test("NYSE hours follow US daylight saving time", () => {
  // 13:45 UTC is 09:45 in New York in July (EDT) but 08:45 in January (EST).
  assert.equal(marketState(nyse, new Date("2026-07-15T13:45:00Z")).isOpen, true);
  assert.equal(marketState(nyse, new Date("2026-01-14T13:45:00Z")).isOpen, false);
  assert.equal(marketState(nyse, new Date("2026-01-14T20:59:00Z")).isOpen, true);
});

test("SIX uses Zurich time", () => {
  assert.equal(marketState(six, new Date("2026-07-15T07:30:00Z")).isOpen, true); // 09:30 CEST
  assert.equal(marketState(six, new Date("2026-01-14T07:30:00Z")).isOpen, false); // 08:30 CET
});

test("markets are closed at weekends", () => {
  assert.equal(marketState(nyse, new Date("2026-07-18T15:00:00Z")).isOpen, false); // Saturday
});
