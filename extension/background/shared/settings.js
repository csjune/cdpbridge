/**
 * Centralized reactive store for extension local settings.
 */

import { sanitizeDomainList } from "./domain-guard.js";

export const BOOLEAN_SETTING_KEYS = Object.freeze([
  "foreignFrameGuardEnabled",
  "autoTabGroupEnabled",
  "collapseTabGroupByDefault",
  "visualOverlayEnabled",
  "blockedDomainsEnabled",
]);

export const DEFAULT_SETTINGS = Object.freeze({
  foreignFrameGuardEnabled: true,
  autoTabGroupEnabled: true,
  collapseTabGroupByDefault: true,
  visualOverlayEnabled: true,
  blockedDomainsEnabled: true,
  blockedDomains: Object.freeze([]),
  profileId: "",
  profileName: "",
});

export function sanitizeProfileName(val) {
  if (typeof val !== "string") return "";
  return val.replace(/\s+/g, " ").trim().slice(0, 32);
}

export function sanitizeProfileId(val) {
  if (typeof val !== "string") return "";
  return val
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, 16);
}

function generateProfileId() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 8);
}

function normalizeSettingValue(key, raw) {
  if (key === "profileId") {
    return raw !== undefined && raw !== null ? sanitizeProfileId(String(raw)) : "";
  }
  if (key === "profileName") {
    return raw !== undefined && raw !== null ? sanitizeProfileName(String(raw)) : "";
  }
  if (key === "blockedDomains") {
    return raw !== undefined ? sanitizeDomainList(raw) : [];
  }
  return raw !== undefined ? Boolean(raw) : DEFAULT_SETTINGS[key];
}

function settingValuesEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

export class SettingsStore {
  #changedDuringLoad = new Set();
  #onStorageChanged = null;

  constructor(chromeApi = globalThis.chrome) {
    this.chromeApi = chromeApi;
    this.cache = {
      ...DEFAULT_SETTINGS,
      blockedDomains: [],
    };
    this.listeners = new Set();
    this.disposed = false;

    this.#onStorageChanged = (changes, area) => {
      if (this.disposed || area !== "local" || !changes || typeof changes !== "object") {
        return;
      }
      const changed = {};
      let hasChange = false;
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (key in changes) {
          this.#changedDuringLoad.add(key);
          const rawNew = changes[key]?.newValue;
          const nextVal = normalizeSettingValue(key, rawNew);
          if (!settingValuesEqual(this.cache[key], nextVal)) {
            this.cache[key] = nextVal;
            changed[key] = Array.isArray(nextVal) ? [...nextVal] : nextVal;
            hasChange = true;
          }
        }
      }
      if (hasChange) {
        const current = this.getAll();
        for (const fn of [...this.listeners]) {
          try {
            fn({ current, changed });
          } catch {
            // Ignore subscriber errors
          }
        }
      }
    };

    this.chromeApi?.storage?.onChanged?.addListener?.(this.#onStorageChanged);
    this.ready = this.#load();
  }

  async #load() {
    try {
      const getFn = this.chromeApi?.storage?.local?.get;
      if (typeof getFn === "function") {
        const items = await Promise.resolve(
          getFn.call(this.chromeApi.storage.local, DEFAULT_SETTINGS)
        );
        if (!this.disposed && items && typeof items === "object") {
          for (const key of Object.keys(DEFAULT_SETTINGS)) {
            if (!this.#changedDuringLoad.has(key) && key in items) {
              this.cache[key] = normalizeSettingValue(key, items[key]);
            }
          }
        }
      }
    } catch {
      // Keep default settings if storage read fails
    }

    if (!this.disposed && !this.cache.profileId && !this.#changedDuringLoad.has("profileId")) {
      const generated = generateProfileId();
      this.cache.profileId = generated;
      try {
        const setFn = this.chromeApi?.storage?.local?.set;
        if (typeof setFn === "function") {
          await Promise.resolve(
            setFn.call(this.chromeApi.storage.local, { profileId: generated })
          ).catch(() => {});
        }
      } catch {
        // Ignore read-only storage mocks
      }
    }
    return this.getAll();
  }

  async ensureReady() {
    return await this.ready;
  }

  get(key) {
    const val = this.cache[key];
    return Array.isArray(val) ? [...val] : val;
  }

  getAll() {
    return {
      ...this.cache,
      blockedDomains: [...this.cache.blockedDomains],
    };
  }

  subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.#onStorageChanged) {
      this.chromeApi?.storage?.onChanged?.removeListener?.(this.#onStorageChanged);
      this.#onStorageChanged = null;
    }
    this.listeners.clear();
  }
}
