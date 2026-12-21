import { test } from "node:test";
import assert from "node:assert/strict";
import AssistantHost, { KEY_MOVED_MESSAGE } from "../src/assistanthost.mjs";
import { memoryKeyStore } from "../src/keystore.mjs";

function memoryStorage(values = {}) {
  return {
    getValue: (k, fallback = null) => (k in values ? values[k] : fallback),
    setValue: (k, v) => { values[k] = v; },
    values,
  };
}

const KEY = "sk-ant-" + "x".repeat(30);

test("a key set through the key store configures the assistant", () => {
  const host = new AssistantHost({ storage: memoryStorage(), manager: {}, keyStore: memoryKeyStore(), send() {} });
  assert.equal(host.state().configured, false);
  assert.equal(host.state().keyProtection, "keychain");
  assert.equal(host.setKey(KEY).ok, true);
  assert.equal(host.state().configured, true);
  assert.equal(host.setKey(null).ok, true);
  assert.equal(host.state().configured, false);
});

test("the key is never written to the settings file", () => {
  const storage = memoryStorage();
  const host = new AssistantHost({ storage, manager: {}, keyStore: memoryKeyStore(), send() {} });
  host.setKey(KEY);
  assert.ok(!JSON.stringify(storage.values).includes("sk-ant-"));
});

test("a bad key is refused", () => {
  const host = new AssistantHost({ storage: memoryStorage(), manager: {}, keyStore: memoryKeyStore(), send() {} });
  assert.equal(host.setKey("hello").ok, false);
});

test("after the move, the no-key errors explain the key must be pasted again", () => {
  const storage = memoryStorage({ keyMoved: true });
  const host = new AssistantHost({ storage, manager: {}, keyStore: memoryKeyStore(), send() {} });
  assert.equal(host.ask("hi").error, KEY_MOVED_MESSAGE);
  assert.throws(() => host.claudeBrain(), { message: KEY_MOVED_MESSAGE });
  host.setKey(KEY);
  assert.equal(storage.values.keyMoved, false);
});
