import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTradingHours } from "../src/sessions.mjs";

test("new format with holidays, in the exchange's time zone", () => {
  const h = parseTradingHours("20261224:0930-20261224:1300;20261225:CLOSED;20261228:0930-20261228:1600", "US/Eastern");
  assert.deepEqual(h.closedDays, ["2026-12-25"]);
  assert.equal(h.sessions.length, 2);
  assert.equal(h.sessions[0].start, Date.UTC(2026, 11, 24, 14, 30), "early close on Christmas Eve");
  assert.equal(h.sessions[0].end, Date.UTC(2026, 11, 24, 18, 0));
});

test("old format with two sessions a day", () => {
  const h = parseTradingHours("20260715:0900-1200,1300-1600;20260716:CLOSED", "Hongkong");
  assert.equal(h.sessions.length, 2);
  assert.equal(h.sessions[1].start, Date.UTC(2026, 6, 15, 5, 0), "13:00 in Hong Kong");
});

test("unreadable input gives null", () => {
  assert.equal(parseTradingHours("", "US/Eastern"), null);
  assert.equal(parseTradingHours("20260715:0900-1200", "Not/AZone"), null);
});
