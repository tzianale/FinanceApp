import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import FinnhubFeed from "../src/feeds/finnhub.mjs";

async function startServer(onConnection) {
  const server = new WebSocketServer({ port: 0 });
  server.on("connection", onConnection);
  await once(server, "listening");
  return { server, endpoint: `ws://127.0.0.1:${server.address().port}` };
}

test("without a key it reports no-key and does not connect", () => {
  const api = new FinnhubFeed({ apiKey: "" }, ["AAPL"]);
  const states = [];
  api.on("status", (s) => states.push(s));
  api.connect();
  assert.deepEqual(states, ["no-key"]);
  assert.equal(api.ws, null);
});

test("subscribes on open and keeps the latest trade per symbol", async (t) => {
  const received = [];
  const { server, endpoint } = await startServer((socket) => {
    socket.on("message", (m) => {
      received.push(JSON.parse(m));
      if (received.length === 2) {
        socket.send(JSON.stringify({
          type: "trade",
          data: [
            { s: "AAPL", p: 100, t: 1 },
            { s: "AAPL", p: 101, t: 3 },
            { s: "AAPL", p: 99, t: 2 }, // out of order, older
            { s: "MSFT", p: 400, t: 1 },
            { s: "TSLA", p: 1, t: 1 }, // not subscribed
          ],
        }));
      }
    });
  });
  const api = new FinnhubFeed({ apiKey: "key" }, ["AAPL", "MSFT"], { endpoint, flushInterval: 20 });
  t.after(() => { api.close(); server.close(); });

  api.connect();
  const [trades] = await once(api, "trades");
  assert.deepEqual(received.map((m) => `${m.type}:${m.symbol}`), ["subscribe:AAPL", "subscribe:MSFT"]);
  const bySymbol = Object.fromEntries(trades.map((tr) => [tr.symbol, tr.price]));
  assert.deepEqual(bySymbol, { AAPL: 101, MSFT: 400 });
  assert.equal(api.status, "live");
});

test("subscribing before the socket opens does not throw", async (t) => {
  const { server, endpoint } = await startServer(() => {});
  const api = new FinnhubFeed({ apiKey: "key" }, [], { endpoint });
  t.after(() => { api.close(); server.close(); });
  api.connect();
  assert.doesNotThrow(() => api.subscribe("AAPL"));
  assert.ok(api.symbols.has("AAPL"));
});

test("a rejected key is reported as auth-error", async (t) => {
  const { server, endpoint } = await startServer((socket) => {
    socket.send(JSON.stringify({ type: "error", msg: "Invalid API key" }));
  });
  const api = new FinnhubFeed({ apiKey: "bad" }, ["AAPL"], { endpoint });
  t.after(() => { api.close(); server.close(); });
  const states = [];
  api.on("status", (s) => states.push(s));
  api.connect();
  await new Promise((r) => api.on("status", (s) => s === "auth-error" && r()));
  assert.ok(states.includes("auth-error"));
});
