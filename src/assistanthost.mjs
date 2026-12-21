/**
 * Main-process side of the assistant: keeps the API key (encrypted with the
 * system keychain through Electron's safeStorage), the chosen model, one
 * conversation, and a transcript the window can redraw after navigating.
 */
import Anthropic from "@anthropic-ai/sdk";
import { Assistant, MODELS, DEFAULT_MODEL, describeError } from "./assistant.mjs";
import { rankCandidates } from "./scoutai.mjs";
import { claudeBrain } from "./daytrader/claudebrain.mjs";

export default class AssistantHost {
  /**
   * @param {{ storage, manager, safeStorage, send: (event) => void }} options
   */
  constructor({ storage, manager, safeStorage, send }) {
    this.storage = storage;
    this.manager = manager;
    this.safeStorage = safeStorage;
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
    const saved = this.storage.getValue("assistantKey", null);
    if (!saved || !this.safeStorage.isEncryptionAvailable()) return null;
    try {
      return this.safeStorage.decryptString(Buffer.from(saved, "base64"));
    } catch {
      return null; // encrypted on another machine or user account
    }
  }

  /** Linux without a keyring falls back to a fixed key: say so instead of claiming encryption. */
  #keyProtection() {
    const backend = this.safeStorage.getSelectedStorageBackend?.();
    return backend === "basic_text" ? "weak" : "keychain";
  }

  state() {
    return {
      configured: Boolean(this.#key()),
      canStoreKey: this.safeStorage.isEncryptionAvailable(),
      keyProtection: this.#keyProtection(),
      model: this.model,
      models: MODELS,
      busy: this.assistant?.busy ?? false,
      transcript: this.transcript,
    };
  }

  setKey(key) {
    if (key === null) {
      this.storage.setValue("assistantKey", null);
    } else {
      const clean = String(key).trim();
      if (!/^sk-ant-[\w-]{20,}$/.test(clean)) return { ok: false, error: "That doesn't look like an Anthropic API key. It starts with sk-ant-." };
      if (!this.safeStorage.isEncryptionAvailable()) return { ok: false, error: "This system can't store the key safely." };
      this.storage.setValue("assistantKey", this.safeStorage.encryptString(clean).toString("base64"));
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
    if (!apiKey) return { ...result, ranking: null, rankError: "Add a Claude API key on the Assistant page to get Claude's comparison." };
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
    if (!apiKey) throw new Error("Add a Claude API key on the Assistant page first.");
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
    if (!assistant) return { ok: false, error: "Add your Anthropic API key in Settings first." };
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
