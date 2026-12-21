import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import FinnhubFeed from "../src/feeds/finnhub.mjs";

// Never reach the real REST API from tests.
const noQuotes = async () => ({ ok: false, status: 503 });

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
  const api = new FinnhubFeed({ apiKey: "key" }, ["AAPL", "MSFT"], { endpoint, fetch: noQuotes, flushInterval: 20 });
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
  const api = new FinnhubFeed({ apiKey: "key" }, [], { endpoint, fetch: noQuotes });
  t.after(() => { api.close(); server.close(); });
  api.connect();
  assert.doesNotThrow(() => api.subscribe("AAPL"));
  assert.ok(api.symbols.has("AAPL"));
});

test("a rejected key is reported as auth-error", async (t) => {
  const { server, endpoint } = await startServer((socket) => {
    socket.send(JSON.stringify({ type: "error", msg: "Invalid API key" }));
  });
  const api = new FinnhubFeed({ apiKey: "bad" }, ["AAPL"], { endpoint, fetch: noQuotes });
  t.after(() => { api.close(); server.close(); });
  const states = [];
  api.on("status", (s) => states.push(s));
  api.connect();
  await new Promise((r) => api.on("status", (s) => s === "auth-error" && r()));
  assert.ok(states.includes("auth-error"));
});

test("a REST quote supplies the previous close and a starting price", async (t) => {
  const { server, endpoint } = await startServer(() => {});
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ c: 231.5, pc: 228, t: 1700000000 }) };
  };
  const api = new FinnhubFeed({ apiKey: "k&y" }, ["AAPL"], { endpoint, fetch, flushInterval: 20 });
  t.after(() => { api.close(); server.close(); });
  const reference = once(api, "reference");
  api.connect();
  const [ref] = await reference;
  assert.deepEqual(ref, { symbol: "AAPL", prevClose: 228 });
  const [trades] = await once(api, "trades");
  assert.equal(trades[0].price, 231.5);
  assert.equal(trades[0].isClose, true);
  assert.equal(trades[0].time, 1700000000000);
  assert.ok(urls[0].endsWith("/quote?symbol=AAPL&token=k%26y"));
});

test("history: a plan without candles gets a clear message", async () => {
  const fetch = async () => ({ ok: false, status: 403 });
  const api = new FinnhubFeed({ apiKey: "free" }, ["AAPL"], { fetch });
  await assert.rejects(api.getHistory("AAPL", "1M"), /plan doesn't include price history/);
});

test("history: candles become bars", async () => {
  let url;
  const fetch = async (u) => {
    url = u;
    return { ok: true, status: 200, json: async () => ({ s: "ok", t: [200, 100], o: [2, 1], h: [2, 1], l: [2, 1], c: [2.5, 1.5] }) };
  };
  const api = new FinnhubFeed({ apiKey: "paid" }, ["AAPL"], { fetch });
  const bars = await api.getHistory("AAPL", "1Y");
  assert.deepEqual(bars.map((b) => [b.t, b.c]), [[100000, 1.5], [200000, 2.5]]);
  assert.match(url, /\/stock\/candle\?symbol=AAPL&resolution=D&from=\d+&to=\d+&token=paid$/);
});
