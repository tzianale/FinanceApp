import WebSocket from "ws";
import PriceFeed from "./feed.mjs";
import { RANGES, cleanBars } from "../history.mjs";

const ENDPOINT = "wss://ws.finnhub.io";
const REST = "https://finnhub.io/api/v1";

/**
 * Live trades from Finnhub's WebSocket feed. The free plan covers US stocks
 * and crypto pairs such as BINANCE:BTCUSDT.
 */
export default class FinnhubFeed extends PriceFeed {
  /**
   * @param {{ apiKey: string }} settings
   * @param {string[]} symbols
   * @param {{ endpoint?: string, rest?: string, fetch?: typeof fetch, flushInterval?: number }} options  For tests.
   */
  constructor({ apiKey }, symbols = [], { endpoint = ENDPOINT, rest = REST, fetch: fetchImpl = globalThis.fetch, ...options } = {}) {
    super(symbols, options);
    this.apiKey = apiKey;
    this.endpoint = endpoint;
    this.rest = rest;
    this.fetch = fetchImpl;
    this.quoted = new Set();
    this.ws = null;
    this.receivedMessage = false;
  }

  connect() {
    this.#teardown();
    if (!this.apiKey) {
      this.setStatus("no-key");
      return;
    }

    this.setStatus("connecting");
    this.receivedMessage = false;
    const ws = new WebSocket(`${this.endpoint}?token=${encodeURIComponent(this.apiKey)}`);
    this.ws = ws;

    ws.on("open", () => {
      this.resetBackoff();
      this.setStatus("live");
      this.symbols.forEach((symbol) => {
        this.#send("subscribe", symbol);
        this.#quote(symbol);
      });
      this.startFlushing();
    });

    ws.on("message", (raw) => this.#handleMessage(raw));

    // Finnhub may reject a bad token during the handshake with HTTP 401.
    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        this.setStatus("auth-error");
        this.ws = null;
        ws.terminate();
      }
    });

    ws.on("error", () => {
      // "close" follows and handles the reconnect.
    });

    ws.on("close", () => {
      if (this.ws !== ws) return; // replaced or closed on purpose
      this.ws = null;
      this.stopFlushing();
      // A rejected key won't start working on retry; wait for a new one.
      if (this.status === "auth-error") return;
      this.setStatus("offline");
      this.scheduleReconnect();
    });
  }

  onSubscribe(symbol) {
    this.#send("subscribe", symbol);
    if (this.status === "live") this.#quote(symbol);
  }

  /**
   * One REST quote per symbol gives the previous close and, while the market
   * is closed, a last price to show until trades arrive.
   */
  async #quote(symbol) {
    if (this.quoted.has(symbol)) return;
    this.quoted.add(symbol);
    try {
      const url = `${this.rest}/quote?symbol=${encodeURIComponent(symbol)}&token=${encodeURIComponent(this.apiKey)}`;
      const res = await this.fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const q = await res.json();
      this.reference(symbol, q.pc);
      if (Number.isFinite(q.c) && q.c > 0 && !this.pending.has(symbol)) {
        this.push({ symbol, price: q.c, time: (q.t || Date.now() / 1000) * 1000, currency: "USD", isClose: true });
      }
    } catch {
      this.quoted.delete(symbol); // try again on the next connect
    }
  }

  get supportsHistory() {
    return true;
  }

  /**
   * Candles from Finnhub's REST API. Most free keys aren't allowed to use it,
   * in which case the chart explains that instead.
   */
  async getHistory(symbol, range) {
    if (!this.apiKey) throw new Error("Add a Finnhub API key in Settings first.");
    const [resolution, span] = RANGES[range].finnhub;
    const to = Math.floor(Date.now() / 1000);
    const from = to - Math.floor(span / 1000);
    const url =
      `${this.rest}/stock/candle?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}` +
      `&from=${from}&to=${to}&token=${encodeURIComponent(this.apiKey)}`;
    const res = await this.fetch(url);
    if (res.status === 401 || res.status === 403) {
      throw new Error("Your Finnhub plan doesn't include price history. Switch to IBKR in Settings for charts.");
    }
    if (!res.ok) throw new Error(`Finnhub couldn't load the history (HTTP ${res.status}).`);
    const data = await res.json();
    if (data.s === "no_data") return [];
    if (data.s !== "ok" || !Array.isArray(data.t)) throw new Error("Finnhub sent no usable history.");
    return cleanBars(data.t.map((t, i) => ({ t: t * 1000, o: data.o[i], h: data.h[i], l: data.l[i], c: data.c[i] })));
  }

  onUnsubscribe(symbol) {
    this.quoted.delete(symbol);
    this.#send("unsubscribe", symbol);
  }

  close() {
    super.close();
    this.#teardown();
  }

  #handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (message.type === "error") {
      // Finnhub reports an invalid or exhausted key as an error message.
      if (!this.receivedMessage) this.setStatus("auth-error");
      return;
    }
    this.receivedMessage = true;
    if (message.type !== "trade" || !Array.isArray(message.data)) return;

    for (const trade of message.data) {
      if (!trade || typeof trade.s !== "string" || !Number.isFinite(trade.p)) continue;
      this.push({ symbol: trade.s, price: trade.p, time: trade.t, currency: "USD" });
    }
  }

  #send(type, symbol) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type, symbol }));
    }
    // Otherwise the symbol is subscribed when the socket opens.
  }

  #teardown() {
    clearTimeout(this.reconnectTimer);
    this.stopFlushing();
    const ws = this.ws;
    this.ws = null;
    if (ws) ws.terminate();
  }
}
