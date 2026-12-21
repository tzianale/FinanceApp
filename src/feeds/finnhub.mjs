import WebSocket from "ws";
import PriceFeed from "./feed.mjs";

const ENDPOINT = "wss://ws.finnhub.io";

/**
 * Live trades from Finnhub's WebSocket feed. The free plan covers US stocks
 * and crypto pairs such as BINANCE:BTCUSDT.
 */
export default class FinnhubFeed extends PriceFeed {
  /**
   * @param {{ apiKey: string }} settings
   * @param {string[]} symbols
   * @param {{ endpoint?: string, flushInterval?: number }} options  For tests.
   */
  constructor({ apiKey }, symbols = [], { endpoint = ENDPOINT, ...options } = {}) {
    super(symbols, options);
    this.apiKey = apiKey;
    this.endpoint = endpoint;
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
      this.symbols.forEach((symbol) => this.#send("subscribe", symbol));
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
  }

  onUnsubscribe(symbol) {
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
