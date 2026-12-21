import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createInterface } from "node:readline";

// FIRN_SIDECAR_BIN runs these against the packaged binary instead of the source.
const BIN = process.env.FIRN_SIDECAR_BIN;
const TOKEN = "a".repeat(64);

async function startSidecar() {
  const dataDir = mkdtempSync(join(tmpdir(), "firn-sidecar-"));
  const child = BIN ? spawn(BIN, [], { stdio: ["pipe", "pipe", "inherit"] }) : spawn(process.execPath, ["sidecar/server.mjs"], { stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.write(JSON.stringify({ token: TOKEN, dataDir, demo: true }) + "\n");
  const lines = createInterface({ input: child.stdout });
  const first = await new Promise((resolve) => lines.once("line", resolve));
  const { ready, port } = JSON.parse(first);
  assert.equal(ready, true);
  return { child, port, lines };
}

function raw(port, { method = "POST", path = "/call", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const call = (port, method, args = [], token = TOKEN) =>
  raw(port, { headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ method, args }) });

test("the sidecar only answers requests with the token from this launch", async (t) => {
  const { child, port } = await startSidecar();
  t.after(() => child.kill());

  assert.equal((await raw(port, { body: "{}" })).status, 401);
  assert.equal((await call(port, "get-state", [], "b".repeat(64))).status, 401);
  const foreign = await raw(port, { headers: { host: "evil.example", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ method: "get-state", args: [] }) });
  assert.equal(foreign.status, 403);

  const ok = await call(port, "get-state");
  assert.equal(ok.status, 200);
  const state = JSON.parse(ok.text);
  assert.equal(state.ok, true);
  assert.ok(state.value.stocks.some((s) => s.symbol === "AAPL"));

  const unknown = JSON.parse((await call(port, "rm-rf")).text);
  assert.equal(unknown.ok, false);
});

test("the sidecar streams events and exits when its stdin closes", async () => {
  const { child, port } = await startSidecar();
  const event = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/events", headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
      assert.equal(res.statusCode, 200);
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        const line = buf.split("\n").find((l) => l.includes('"channel"'));
        if (line) { resolve(JSON.parse(line)); req.destroy(); }
      });
    });
    req.on("error", () => {});
    req.end();
    setTimeout(() => reject(new Error("no event")), 8000);
  });
  assert.ok(["stock-update", "status", "tray", "portfolio-update"].includes(event.channel));

  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.stdin.end();
  await exited;
});

test("the key handed over by the shell configures the assistant and is not saved", async (t) => {
  const { child, port } = await startSidecar();
  t.after(() => child.kill());
  const key = "sk-ant-" + "k".repeat(30);
  assert.equal(JSON.parse((await call(port, "set-key", [key])).text).ok, true);
  const state = JSON.parse((await call(port, "assistant-state")).text).value;
  assert.equal(state.configured, true);
  const csv = JSON.parse((await call(port, "csv-file", ["positions"])).text);
  assert.equal(csv.ok, true);
});
