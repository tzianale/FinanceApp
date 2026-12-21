/**
 * Backend side of the assistant: uses the API key from a key store (see
 * keystore.mjs), keeps the chosen model, one conversation, and a transcript
 * the window can redraw after navigating.
 */
import Anthropic from "@anthropic-ai/sdk";
import { Assistant, MODELS, DEFAULT_MODEL, describeError } from "./assistant.mjs";
import { rankCandidates } from "./scoutai.mjs";
import { claudeBrain } from "./daytrader/claudebrain.mjs";

/** Shown while no key is set after the move from Electron, which left the old key unreadable. */
export const KEY_MOVED_MESSAGE =
  "Firn AI moved to a new engine and can't read your saved API key. Paste it once more on the Settings page; it's now kept in your system keychain.";

export default class AssistantHost {
  /**
   * @param {{ storage, manager, keyStore, send: (event) => void }} options
   */
  constructor({ storage, manager, keyStore, send }) {
    this.storage = storage;
    this.manager = manager;
    this.keyStore = keyStore;
    this.send = send;
    this.assistant = null;
    this.scoutClient = null;
    this.transcript = []; // { role: "user"|"assistant", text, tools: string[], error?, stopped? }
  }

  get model() {
    const saved = this.storage.getValue("assistantModel", DEFAULT_MODEL);
    return MODELS.some((m) => m.id === saved) ? saved : DEFAULT_MODEL;
  }

  #key() {
    return this.keyStore.get() || null;
  }

  /** The error to show when no key is set. */
  #noKey(fallback) {
    return this.storage.getValue("keyMoved", false) ? KEY_MOVED_MESSAGE : fallback;
  }

  state() {
    return {
      configured: Boolean(this.#key()),
      canStoreKey: this.keyStore.available,
      keyProtection: this.keyStore.protection,
      model: this.model,
      models: MODELS,
      busy: this.assistant?.busy ?? false,
      transcript: this.transcript,
    };
  }

  setKey(key) {
    if (key === null) {
      this.keyStore.set(null);
    } else {
      const clean = String(key).trim();
      if (!/^sk-ant-[\w-]{20,}$/.test(clean)) return { ok: false, error: "That doesn't look like an Anthropic API key. It starts with sk-ant-." };
      if (!this.keyStore.available) return { ok: false, error: "This system can't store the key safely." };
      this.keyStore.set(clean);
      if (this.storage.getValue("keyMoved", false)) this.storage.setValue("keyMoved", false);
    }
    this.assistant?.stop();
    this.assistant = null;
    this.scoutClient = null;
    return { ok: true, state: this.state() };
  }

  setModel(model) {
    if (!MODELS.some((m) => m.id === model)) return { ok: false, error: "Unknown model." };
    this.storage.setValue("assistantModel", model);
    // Keep the conversation; the next question goes to the new model.
    if (this.assistant) this.assistant.model = model;
    return { ok: true, state: this.state() };
  }

  /**
   * Options Scout: the app finds and prices candidates; Claude, when a key
   * is set, ranks and explains them. The last result is kept so a pick can
   * become an order ticket with the app's own numbers.
   */
  async scout(request) {
    const result = await this.manager.scoutOptions(request);
    if (!result.ok) return result;
    this.lastScout = result;
    if (!result.candidates.length) return { ...result, ranking: null };
    const apiKey = this.#key();
    if (!apiKey) return { ...result, ranking: null, rankError: this.#noKey("Add a Claude API key on the Assistant page to get Claude's comparison.") };
    try {
      this.scoutClient ??= new Anthropic({ apiKey });
      const ranking = await rankCandidates(this.scoutClient, this.model, result);
      return { ...result, ranking };
    } catch (error) {
      return { ...result, ranking: null, rankError: describeError(error) };
    }
  }

  /** Claude as the DayTrader's decision maker, with the key and model chosen here. */
  claudeBrain() {
    const apiKey = this.#key();
    if (!apiKey) throw new Error(this.#noKey("Add a Claude API key on the Assistant page first."));
    return claudeBrain(new Anthropic({ apiKey }), this.model);
  }

  /** Turns a scouted candidate into an order ticket for the user to check and send. */
  async proposeScoutPick(id) {
    const c = this.lastScout?.candidates.find((x) => x.id === id);
    if (!c) return { ok: false, error: "That suggestion is no longer available. Run the scout again." };
    return this.manager.proposeOrder(
      { kind: "assistant", name: "Options Scout" },
      {
        kind: "option", symbol: c.symbol, strategy: c.strategy, quantity: c.contracts, limitPrice: c.net, tif: "DAY",
        legs: c.legs.map((l) => ({ action: l.action, right: l.right, strike: l.strike, expiry: l.expiry })),
        reason: `${c.label}, ${this.lastScout.request.view} view over ${this.lastScout.request.horizon}. Breakeven ${c.breakeven}, chance of profit about ${Math.round(c.pop * 100)}%.`,
      }
    );
  }

  #assistant() {
    if (this.assistant) return this.assistant;
    const apiKey = this.#key();
    if (!apiKey) return null;
    this.assistant = new Assistant({ client: new Anthropic({ apiKey }), manager: this.manager, model: this.model });
    return this.assistant;
  }

  ask(question) {
    const assistant = this.#assistant();
    if (!assistant) return { ok: false, error: this.#noKey("Add your Anthropic API key in Settings first.") };
    if (assistant.busy) return { ok: false, error: "Wait for the current answer to finish." };
    const text = String(question ?? "").trim().slice(0, 4000);
    if (!text) return { ok: false, error: "Type a question." };

    this.transcript.push({ role: "user", text, tools: [] });
    const reply = { role: "assistant", text: "", tools: [], proposals: [] };
    this.transcript.push(reply);
    let turnStart = 0;
    assistant.ask(text, (event) => {
      if (event.type === "turn") {
        if (reply.text && !reply.text.endsWith("\n\n")) reply.text += "\n\n";
        turnStart = reply.text.length;
      } else if (event.type === "text") {
        reply.text += event.delta;
      } else if (event.type === "retry") {
        reply.text = reply.text.slice(0, turnStart);
      } else if (event.type === "proposal") {
        reply.proposals.push(event.id);
      } else if (event.type === "tool") {
        reply.tools.push(event.label);
      } else if (event.type === "error") {
        reply.error = event.message;
      } else if (event.type === "done") {
        reply.text = reply.text.trimEnd();
        if (event.stopped) reply.stopped = true;
      }
      this.send({ ...event, reply });
    });
    return { ok: true };
  }

  stop() {
    this.assistant?.stop();
  }

  reset() {
    this.assistant?.reset();
    this.transcript = [];
    return this.state();
  }
}
