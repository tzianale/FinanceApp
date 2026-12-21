/**
 * Order proposals and their life: proposed → sending → working → filled,
 * or declined, expired, cancelled, failed. A proposal comes from a source
 * (Claude now; the user's own bots later, through the same propose()), and
 * only confirm(), called when the user clicks Send, ever reaches the broker.
 *
 * Every step is kept with its time, so the list doubles as an audit log.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { parseOrder, checkOrder, parseOptionOrder, checkOptionOrder } from "./guard.mjs";

const parse = (input) => (input?.kind === "option" ? parseOptionOrder(input) : parseOrder(input));
const check = (order, ctx) => (order.kind === "option" ? checkOptionOrder(order, ctx) : checkOrder(order, ctx));

const EXPIRE_MS = 15 * 60_000; // prices move; an old proposal must be made again
const KEEP = 300; // proposals kept on disk

export const OPEN = new Set(["proposed", "sending", "working"]);
const SENT = new Set(["sending", "working", "filled", "partly filled"]);

/** Local calendar day of a time, for the daily limit. */
const dayOf = (ms) => new Date(ms).toDateString();

export default class ProposalBook extends EventEmitter {
  /**
   * @param {{ storage, context: (order) => object, broker: () => object|null, now?: () => number, simulated?: boolean }} options
   *   context(order) gives checkOrder's ctx without sentToday; broker() is the
   *   feed that can submitOrder/cancelOrder, or null when not connected.
   */
  constructor({ storage, context, broker, now = Date.now, simulated = false }) {
    super();
    this.storage = storage;
    this.context = context;
    this.broker = broker;
    this.now = now;
    this.list = storage.getValue("proposals", []);
    // Anything mid-send when the app quit is unknown now; TWS has the truth.
    for (const p of this.list) {
      if (p.status === "proposed") this.#set(p, "expired", "The app was closed");
      if (p.status === "sending") this.#set(p, "failed", "The app was closed while sending; check TWS");
      // The demo's simulated broker forgets its orders when the app quits; IBKR doesn't.
      if (simulated && p.status === "working") this.#set(p, "cancelled", "Demo orders end when the app closes");
    }
  }

  all() {
    this.#expire();
    return this.list.slice(-60).reverse();
  }

  get(id) {
    return this.list.find((p) => p.id === id) ?? null;
  }

  /** Value of orders sent today, in the base currency. */
  sentToday() {
    const today = dayOf(this.now());
    return this.list
      .filter((p) => SENT.has(p.status) && p.sentAt && dayOf(p.sentAt) === today)
      .reduce((sum, p) => sum + (p.valueBase ?? 0), 0);
  }

  async #ctx(order) {
    return { ...(await this.context(order)), sentToday: this.sentToday(), now: this.now() };
  }

  /**
   * A source proposes an order. It is checked at once; one that fails isn't
   * kept, and the source is told why.
   * @param {{ kind: "assistant"|"bot", name: string }} source
   */
  async propose(source, input) {
    const { order, error } = parse(input);
    if (error) return { ok: false, error };
    const result = check(order, await this.#ctx(order));
    if (!result.ok) {
      return { ok: false, error: "The order doesn't pass the checks.", problems: result.checks.filter((c) => !c.ok).map((c) => c.text) };
    }
    const proposal = {
      id: randomUUID(),
      source: { kind: source.kind, name: String(source.name).slice(0, 60) },
      ...order,
      currency: result.currency,
      value: result.value,
      valueBase: result.valueBase,
      baseCurrency: result.baseCurrency,
      multiplier: result.multiplier ?? null,
      maxLoss: result.maxLoss ?? null,
      checks: result.checks,
      status: "proposed",
      createdAt: this.now(),
      history: [],
      orderId: null,
      filled: 0,
      avgPrice: null,
    };
    proposal.history.push({ at: proposal.createdAt, status: "proposed", note: `Proposed by ${proposal.source.name}` });
    this.list.push(proposal);
    this.#save("proposed", proposal);
    return { ok: true, proposal };
  }

  /** The user clicked Send. Checks run again with fresh prices and limits. */
  async confirm(id) {
    this.#expire();
    const p = this.get(id);
    if (!p) return { ok: false, error: "That proposal no longer exists." };
    if (p.status !== "proposed") return { ok: false, error: `This order is already ${p.status}.` };
    const ctx = await this.#ctx(p);
    const result = check(p, ctx);
    p.checks = result.checks;
    if (!result.ok) {
      this.#save("checked", p);
      return { ok: false, error: "The order no longer passes the checks.", problems: result.checks.filter((c) => !c.ok).map((c) => c.text) };
    }
    const broker = this.broker();
    if (!broker?.supportsOrders) return { ok: false, error: "Not connected to a broker that can take orders." };
    p.valueBase = result.valueBase;
    p.sentAt = this.now();
    this.#set(p, "sending", "Confirmed by you");
    this.#save("sending", p);
    try {
      p.orderId = await broker.submitOrder({
        kind: p.kind ?? "stock", symbol: p.symbol, side: p.side, quantity: p.quantity, limitPrice: p.limitPrice, tif: p.tif,
        legs: p.legs ?? null, multiplier: p.multiplier ?? null,
        account: ctx.account.id, ref: `financeapp:${p.id.slice(0, 8)}`,
      });
      this.#save("sent", p);
      return { ok: true, proposal: p };
    } catch (error) {
      this.#set(p, "failed", error.message);
      this.#save("failed", p);
      return { ok: false, error: error.message };
    }
  }

  decline(id) {
    const p = this.get(id);
    if (!p || p.status !== "proposed") return { ok: false, error: "Only a proposal that wasn't sent can be declined." };
    this.#set(p, "declined", "Declined by you");
    this.#save("declined", p);
    return { ok: true };
  }

  /** Cancels a sent order that is still working. */
  async cancel(id) {
    const p = this.get(id);
    if (!p || !["sending", "working"].includes(p.status) || p.orderId === null) return { ok: false, error: "Only a working order can be cancelled." };
    const broker = this.broker();
    if (!broker?.supportsOrders) return { ok: false, error: "Not connected to the broker." };
    try {
      await broker.cancelOrder(p.orderId);
      p.history.push({ at: this.now(), status: p.status, note: "Cancel requested" });
      this.#save("cancel", p);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /** Status from the broker for an order this app sent. */
  update({ orderId, status, filled, avgPrice }) {
    const p = this.list.find((x) => x.orderId === orderId && x.orderId !== null);
    if (!p || !OPEN.has(p.status)) return;
    if (Number.isFinite(filled)) p.filled = filled;
    if (Number.isFinite(avgPrice) && avgPrice > 0) p.avgPrice = avgPrice;
    const next =
      status === "Filled" ? "filled"
      : status === "Cancelled" || status === "ApiCancelled" ? (p.filled > 0 ? "partly filled" : "cancelled")
      : status === "Inactive" ? "failed"
      : "working";
    if (next === p.status) return this.#save("progress", p);
    this.#set(p, next, next === "working" ? `${status} at IBKR` : null);
    this.#save(next, p);
  }

  /** An error from the broker about one of this app's orders. */
  fail({ orderId, message }) {
    const p = this.list.find((x) => x.orderId === orderId && x.orderId !== null);
    if (!p || !OPEN.has(p.status)) return;
    this.#set(p, "failed", message);
    this.#save("failed", p);
  }

  #expire() {
    let changed = false;
    for (const p of this.list) {
      if (p.status === "proposed" && this.now() - p.createdAt > EXPIRE_MS) {
        this.#set(p, "expired", "Not confirmed within 15 minutes");
        changed = true;
      }
    }
    if (changed) this.#save("expired", null);
  }

  #set(p, status, note) {
    p.status = status;
    p.history.push({ at: this.now(), status, note: note ?? null });
  }

  #save(what, proposal) {
    this.list = this.list.slice(-KEEP);
    this.storage.setValue("proposals", this.list);
    this.emit("change", { what, proposal });
  }
}
