import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import DataStorage, { fileStore } from "../src/datastorage.mjs";
import Stock from "../src/stock.mjs";

const tempDir = () => mkdtempSync(join(tmpdir(), "firn-store-"));

test("a file store keeps the watchlist and prefs in the given folder", () => {
  const dir = tempDir();
  const storage = new DataStorage("config", { Store: fileStore(dir) });
  storage.saveWatchlist([new Stock("AAPL", { price: 190, currency: "USD" })]);
  storage.setAppPrefs({ closeToTray: false });

  const again = new DataStorage("config", { Store: fileStore(dir) });
  assert.deepEqual(again.loadWatchlist().map((s) => s.symbol), ["AAPL"]);
  assert.equal(again.getAppPrefs().closeToTray, false);
  if (process.platform !== "win32") assert.equal(statSync(join(dir, "config.json")).mode & 0o777, 0o600);
});

test("the demo store is a separate file", () => {
  const dir = tempDir();
  new DataStorage("demo", { Store: fileStore(dir) }).setValue("x", 1);
  assert.equal(new DataStorage("config", { Store: fileStore(dir) }).getValue("x"), null);
  assert.equal(new DataStorage("demo", { Store: fileStore(dir) }).getValue("x"), 1);
});
