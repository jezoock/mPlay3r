import type { PluginManifest, PluginOrigin, PluginStorage } from './types';
import { validatePluginManifest } from './validation';

const STORAGE_PREFIX = 'mplay3r.plugins.v1.';
const REGISTRY_KEY = 'registry';
const THEME_KEY = 'theme';
const LOCK_NAME = 'mplay3r-plugins';

/** Pluggable persistence backend for plugin state and per-plugin scoped storage. */
export interface PluginStorageBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  listKeys(prefix: string): Promise<string[]>;
}

/** In-memory storage backend (for headless environments, SSR, and deterministic unit tests). */
export function createMemoryPluginStorage(): PluginStorageBackend {
  const store = new Map<string, string>();
  return {
    async getItem(key) {
      return store.get(key) ?? null;
    },
    async setItem(key, value) {
      store.set(key, value);
    },
    async removeItem(key) {
      store.delete(key);
    },
    async listKeys(prefix) {
      return Array.from(store.keys()).filter(k => k.startsWith(prefix));
    },
  };
}

/** Default browser localStorage backend with graceful fallback to memory when unavailable. */
export function createDefaultPluginStorage(): PluginStorageBackend {
  const memoryFallback = createMemoryPluginStorage();
  const hasLocalStorage = (): boolean => {
    try {
      return typeof localStorage !== 'undefined' && localStorage !== null;
    } catch {
      return false;
    }
  };

  return {
    async getItem(key) {
      if (!hasLocalStorage()) {
        return memoryFallback.getItem(key);
      }
      try {
        return localStorage.getItem(`${STORAGE_PREFIX}${key}`);
      } catch {
        return memoryFallback.getItem(key);
      }
    },
    async setItem(key, value) {
      if (!hasLocalStorage()) {
        return memoryFallback.setItem(key, value);
      }
      try {
        localStorage.setItem(`${STORAGE_PREFIX}${key}`, value);
      } catch {
        await memoryFallback.setItem(key, value);
      }
    },
    async removeItem(key) {
      if (!hasLocalStorage()) {
        return memoryFallback.removeItem(key);
      }
      try {
        localStorage.removeItem(`${STORAGE_PREFIX}${key}`);
      } catch {
        await memoryFallback.removeItem(key);
      }
    },
    async listKeys(prefix) {
      if (!hasLocalStorage()) {
        return memoryFallback.listKeys(prefix);
      }
      const fullPrefix = `${STORAGE_PREFIX}${prefix}`;
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith(fullPrefix)) {
          keys.push(key.slice(STORAGE_PREFIX.length));
        }
      }
      return keys;
    },
  };
}

export interface PersistedPluginEntry {
  /** The choice of the user. A plugin that fails to start stays enabled, with an `error`. */
  enabled: boolean;
  version: string;
  /** Absent from the entries written before plugins were saved with their code. */
  origin?: PluginOrigin;
  /** The registry the plugin was installed from. */
  registryUrl?: string;
  /** SHA-256 digest of the saved code, computed at installation. */
  sha256?: string;
  /** Describes the plugin until its code, the only reference for permissions, is loaded. */
  manifest?: PluginManifest;
  /** Why the plugin did not start the last time. */
  error?: string;
}

export type PersistedPluginRegistry = Record<string, PersistedPluginEntry>;

export async function loadPluginRegistry(backend: PluginStorageBackend): Promise<PersistedPluginRegistry> {
  try {
    const raw = await backend.getItem(REGISTRY_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: PersistedPluginRegistry = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const saved = entry as PersistedPluginEntry | null;
      if (typeof saved?.enabled === 'boolean') {
        const { origin, registryUrl, sha256, error } = saved;
        const { manifest } = validatePluginManifest(saved.manifest);
        result[id] = {
          enabled: saved.enabled,
          version: typeof saved.version === 'string' ? saved.version : '0.0.0',
          ...(typeof origin === 'string' ? { origin } : {}),
          ...(typeof registryUrl === 'string' ? { registryUrl } : {}),
          ...(typeof sha256 === 'string' ? { sha256 } : {}),
          ...(manifest?.id === id ? { manifest } : {}),
          ...(typeof error === 'string' ? { error } : {}),
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export async function savePluginRegistry(backend: PluginStorageBackend, registry: PersistedPluginRegistry): Promise<void> {
  try {
    await backend.setItem(REGISTRY_KEY, JSON.stringify(registry));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

/** The interface chosen by the user: the key of a theme, `null` for the default one, `undefined` before any choice. */
export async function loadThemeChoice(backend: PluginStorageBackend): Promise<string | null | undefined> {
  try {
    const choice = JSON.parse((await backend.getItem(THEME_KEY)) ?? '0') as unknown;
    return choice === null || typeof choice === 'string' ? choice : undefined;
  } catch {
    return undefined;
  }
}

export async function saveThemeChoice(backend: PluginStorageBackend, choice: string | null): Promise<void> {
  try {
    await backend.setItem(THEME_KEY, JSON.stringify(choice));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

let lastTask: Promise<unknown> = Promise.resolve();

/** Runs one task at a time on the saved plugins, among the players of the page and, with Web Locks, among tabs. */
export function lockPluginStorage<T>(task: () => Promise<T>): Promise<T> {
  const result = lastTask.then(async () => {
    let started = false;
    const run = () => {
      started = true;
      return task();
    };
    try {
      return await (navigator.locks.request(LOCK_NAME, run) as Promise<T>);
    } catch (error) {
      if (started) {
        throw error;
      }
      // Web Locks are missing or refused here.
      return run();
    }
  });
  lastTask = result.catch(() => undefined);
  return result;
}

/** Changes the registry as it is now, so that changes made by another player or tab are kept. */
export function updatePluginRegistry(backend: PluginStorageBackend, change: (registry: PersistedPluginRegistry) => void): Promise<void> {
  return lockPluginStorage(async () => {
    const registry = await loadPluginRegistry(backend);
    change(registry);
    await savePluginRegistry(backend, registry);
  });
}

/** Creates a strictly namespaced storage view for a single plugin (`data:<pluginId>:<key>`). */
export function createScopedPluginStorage(pluginId: string, backend: PluginStorageBackend, assertPermission: () => void): PluginStorage {
  const prefix = `data:${pluginId}:`;
  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      assertPermission();
      const raw = await backend.getItem(`${prefix}${key}`);
      if (raw === null) {
        return null;
      }
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      assertPermission();
      await backend.setItem(`${prefix}${key}`, JSON.stringify(value));
    },
    async remove(key: string): Promise<void> {
      assertPermission();
      await backend.removeItem(`${prefix}${key}`);
    },
    async clear(): Promise<void> {
      assertPermission();
      const keys = await backend.listKeys(prefix);
      await Promise.all(keys.map(k => backend.removeItem(k)));
    },
  };
}
