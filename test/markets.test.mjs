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

test("IBKR sessions win over regular hours: holidays and early closes", () => {
  const live = {
    sessions: [
      { start: Date.UTC(2026, 11, 24, 14, 30), end: Date.UTC(2026, 11, 24, 18, 0) }, // early close
      { start: Date.UTC(2026, 11, 28, 14, 30), end: Date.UTC(2026, 11, 28, 21, 0) },
    ],
    closedDays: ["2026-12-25"],
  };
  // 14:00 New York on Christmas Eve: regular hours say open, IBKR says closed early.
  const eve = marketState(nyse, new Date("2026-12-24T19:00:00Z"), live);
  assert.equal(eve.isOpen, false);
  assert.equal(eve.opensAt, Date.UTC(2026, 11, 28, 14, 30));
  const christmas = marketState(nyse, new Date("2026-12-25T16:00:00Z"), live);
  assert.equal(christmas.isOpen, false);
  assert.equal(christmas.holiday, true);
  const open = marketState(nyse, new Date("2026-12-24T15:00:00Z"), live);
  assert.equal(open.isOpen, true);
  assert.equal(open.closesAt, Date.UTC(2026, 11, 24, 18, 0));
});

test("stale IBKR sessions fall back to regular hours", () => {
  const old = { sessions: [{ start: 0, end: 1000 }], closedDays: [] };
  assert.equal(marketState(nyse, new Date("2026-07-15T13:45:00Z"), old).live, false);
});
