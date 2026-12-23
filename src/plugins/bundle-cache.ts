/**
 * The code of the installed plugins, kept in IndexedDB. Loaded on demand: a player without saved plugins never needs it.
 *
 * The registry (`storage.ts`) says which code is the right one, by its SHA-256 digest. Each version has its own record,
 * so that writing the registry is what switches from one version to the next.
 */
import type { PluginBundle, PluginBundleBackend } from './host';
import { PluginIntegrityError, sha256Hex, verifySha256 } from './integrity';
import { loadPluginRegistry, lockPluginStorage, savePluginRegistry } from './storage';
import type { PersistedPluginEntry, PluginStorageBackend } from './storage';
import { PluginValidationError } from './types';
import type { MPlay3rPlugin, PluginManifest } from './types';

const DB_NAME = 'mplay3r-plugins';
const DB_VERSION = 1;
const STORE_NAME = 'bundles';
/** A browser may leave a request without an answer. */
const DB_TIMEOUT_MS = 3000;

const UNFINISHED_STARTS_KEY = 'unfinished-starts';
const MAX_UNFINISHED_STARTS = 2;
/** A page that still answers after this time was not frozen by a plugin that was starting. */
const START_OVER_MS = 3000;

let unresponsive = false;
let frozenAtStart: Promise<boolean> | undefined;

/** Opens the database for one transaction, then closes it: an open connection would block the upgrades of other tabs. */
function runTransaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (unresponsive) {
      throw new Error('IndexedDB does not answer.');
    }
    if (typeof indexedDB === 'undefined') {
      throw new Error('IndexedDB is not available.');
    }
    const timer = setTimeout(() => {
      unresponsive = true;
      reject(new Error('IndexedDB does not answer.'));
    }, DB_TIMEOUT_MS);
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      unresponsive = false;
      finish();
    };
    const fail = (error: unknown) => settle(() => reject(error ?? new Error('IndexedDB refused the operation.')));

    try {
      const opening = indexedDB.open(DB_NAME, DB_VERSION);
      opening.onupgradeneeded = () => opening.result.createObjectStore(STORE_NAME, { keyPath: ['id', 'sha256'] });
      opening.onerror = () => fail(opening.error);
      opening.onsuccess = () => {
        const db = opening.result;
        try {
          const transaction = db.transaction(STORE_NAME, mode);
          const request = action(transaction.objectStore(STORE_NAME));
          // A full disk is only reported when the transaction ends.
          transaction.oncomplete = () => settle(() => resolve(request.result));
          transaction.onabort = () => fail(transaction.error);
        } catch (error) {
          fail(error);
        } finally {
          db.close();
        }
      };
    } catch (error) {
      fail(error);
    }
  });
}

export const indexedDbBundles: PluginBundleBackend = {
  get: (id, sha256) => runTransaction<PluginBundle | undefined>('readonly', store => store.get([id, sha256])),
  put: async bundle => void (await runTransaction('readwrite', store => store.put(bundle))),
  remove: async (id, exceptSha256) => {
    await runTransaction('readwrite', store => {
      const keys = store.getAllKeys(IDBKeyRange.bound([id], [id, []]));
      keys.onsuccess = () => (keys.result as [string, string][]).filter(key => key[1] !== exceptSha256).forEach(key => store.delete(key));
      return keys;
    });
  },
};

/** Saves the code of an installed plugin and its registry entry. Fails if they would not be there at the next start. */
export async function savePluginBundle(
  storage: PluginStorageBackend,
  bundles: PluginBundleBackend,
  manifest: PluginManifest,
  bytes: Uint8Array,
  entry: PersistedPluginEntry,
): Promise<void> {
  const { id, version } = manifest;
  const sha256 = await sha256Hex(bytes);
  await lockPluginStorage(async () => {
    const registry = await loadPluginRegistry(storage);
    const replaced = registry[id]?.sha256;
    await bundles.put({ id, version, sha256, origin: entry.origin, bytes });
    registry[id] = { ...entry, version, sha256, manifest };
    await savePluginRegistry(storage, registry);
    const written = (await loadPluginRegistry(storage))[id]?.sha256 === sha256;
    // The previous version if the new one is in place, the new one otherwise. A leftover is harmless.
    await bundles.remove(id, written ? sha256 : replaced).catch(() => undefined);
    if (!written) {
      throw new Error('The storage of the browser is full or blocked.');
    }
  });
}

/** Removes the saved code of a plugin, but the version the registry names: another tab may have installed it again. */
export function prunePluginBundles(storage: PluginStorageBackend, bundles: PluginBundleBackend, id: string): Promise<void> {
  return lockPluginStorage(async () => bundles.remove(id, (await loadPluginRegistry(storage))[id]?.sha256));
}

/** Reads the saved code of a plugin and loads it, only if its digest is the one recorded at installation. */
export async function loadSavedPlugin(storage: PluginStorageBackend, bundles: PluginBundleBackend, id: string): Promise<MPlay3rPlugin> {
  const bytes = await lockPluginStorage(async () => {
    const sha256 = (await loadPluginRegistry(storage))[id]?.sha256;
    const bundle = sha256 ? await bundles.get(id, sha256) : undefined;
    if (!sha256 || !bundle) {
      throw new Error(`The code of plugin "${id}" was not saved: remove it, then install it again.`);
    }
    const check = await verifySha256(bundle.bytes, sha256);
    if (!check.ok) {
      throw new PluginIntegrityError(id, check.expected, check.actual);
    }
    return bundle.bytes;
  });
  return loadPluginModule(bytes);
}

/**
 * Tells whether the page froze the last times it started its plugins. Reloading would then freeze it again, before the
 * user can remove the faulty one. The next start is a normal one again.
 *
 * All the players of the page count as one start, which is over once it has lasted long enough or the page is closed.
 */
export function hasFrozenAtStart(storage: PluginStorageBackend): Promise<boolean> {
  return (frozenAtStart ??= (async () => {
    const isOver = () => void storage.removeItem(UNFINISHED_STARTS_KEY);
    const unfinished = Number(await storage.getItem(UNFINISHED_STARTS_KEY)) || 0;
    if (unfinished >= MAX_UNFINISHED_STARTS) {
      isOver();
      return true;
    }
    await storage.setItem(UNFINISHED_STARTS_KEY, String(unfinished + 1));
    setTimeout(isOver, START_OVER_MS);
    addEventListener('pagehide', isOver, { once: true });
    return false;
  })());
}

/** Loads the ES module of a plugin from an ephemeral Blob URL (revoked immediately after import). */
export async function loadPluginModule(sourceBytes: Uint8Array): Promise<MPlay3rPlugin> {
  const copy = new Uint8Array(new ArrayBuffer(sourceBytes.byteLength));
  copy.set(sourceBytes);
  const url = URL.createObjectURL(new Blob([copy], { type: 'text/javascript;charset=utf-8' }));
  try {
    const mod = (await import(url)) as Record<string, unknown>;
    const candidate = (mod.default ?? mod.plugin ?? mod) as Partial<MPlay3rPlugin> | undefined;
    if (!candidate || typeof candidate.activate !== 'function' || !candidate.manifest) {
      throw new PluginValidationError([
        'Plugin module must export a default or named `plugin` object with `manifest` and `activate(ctx)`.',
      ]);
    }
    return candidate as MPlay3rPlugin;
  } finally {
    URL.revokeObjectURL(url);
  }
}
