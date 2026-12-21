import { test } from "node:test";
import assert from "node:assert/strict";
import { locationsFromXml, pickLocationCodes, scanSymbol, changePct } from "../src/scanner.mjs";

const xml = `<ScanParameterResponse><LocationTree>
  <Location><displayName>US Stocks</displayName><locationCode>STK.US</locationCode>
    <LocationTree><Location><displayName>Listed/NASDAQ</displayName><locationCode>STK.US.MAJOR</locationCode></Location></LocationTree>
  </Location>
  <Location><displayName>SIX Swiss Exchange</displayName><locationCode>STK.EU.SWX</locationCode></Location>
  <Location><displayName>London Stock Exchange</displayName><locationCode>STK.EU.LSE</locationCode></Location>
  <Location><displayName>US Futures</displayName><locationCode>FUT.US</locationCode></Location>
</LocationTree></ScanParameterResponse>`;

test("reads stock locations from scanner parameters", () => {
  const locations = locationsFromXml(xml);
  assert.deepEqual(locations.map((l) => l.code), ["STK.US", "STK.US.MAJOR", "STK.EU.SWX", "STK.EU.LSE"]);
});

test("uses the usual code when offered, else a matching one", () => {
  const codes = pickLocationCodes(locationsFromXml(xml));
  assert.equal(codes.US, "STK.US.MAJOR");
  assert.equal(codes.LSE, "STK.EU.LSE");
  assert.equal(codes.SIX, "STK.EU.SWX", "found by name");
  assert.equal(codes.XETRA, "STK.EU.IBIS", "nothing matches: usual code");
  assert.equal(pickLocationCodes([]).SIX, "STK.EU.EBS");
});

test("scanner results become app symbols", () => {
  assert.equal(scanSymbol("US", "BRK B"), "BRK.B");
  assert.equal(scanSymbol("SIX", "NESN"), "SIX:NESN");
  assert.equal(scanSymbol("SIX", ""), null);
  assert.equal(changePct(110, 100), 10);
  assert.equal(changePct(110, 0), null);
});
