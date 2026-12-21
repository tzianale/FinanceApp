/**
 * Where the Claude API key lives. AssistantHost only sees this interface:
 *   get() -> string | null, set(key | null), available: boolean,
 *   protection: "keychain" | "weak"
 */

/** Keeps the key in memory only; the Tauri shell keeps it in the OS keychain and hands it over. */
export function memoryKeyStore(initial = null, { available = true } = {}) {
  let key = initial;
  return {
    get: () => key,
    set: (next) => { key = next; },
    available,
    protection: "keychain",
  };
}

/** Electron: the key encrypted with safeStorage, saved in the settings file. */
export function safeStorageKeyStore(safeStorage, storage) {
  return {
    get() {
      const saved = storage.getValue("assistantKey", null);
      if (!saved || !safeStorage.isEncryptionAvailable()) return null;
      try {
        return safeStorage.decryptString(Buffer.from(saved, "base64"));
      } catch {
        return null; // encrypted on another machine or user account
      }
    },
    set(key) {
      storage.setValue("assistantKey", key === null ? null : safeStorage.encryptString(key).toString("base64"));
    },
    get available() {
      return safeStorage.isEncryptionAvailable();
    },
    // Linux without a keyring falls back to a fixed key: say so instead of claiming encryption.
    get protection() {
      return safeStorage.getSelectedStorageBackend?.() === "basic_text" ? "weak" : "keychain";
    },
  };
}
