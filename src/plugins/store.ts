import { safeFetcher } from '../core/internal';
import { fetchInTime } from './fetch-in-time';
import type { PluginHost } from './host';
import type { InstallTools, StoreInstallOptions } from './install';
import { DEFAULT_PLUGIN_REGISTRY_URL, isAllowedRemoteUrl, parseRegistryDocument, resolveRegistryEntryUrl } from './registry';
import type { StoreCatalogItem } from './registry';
import { createDefaultPluginStorage } from './storage';
import type { PluginStorageBackend } from './storage';
import type { InstalledPluginRecord, MPlay3rPlugin, PluginManifest } from './types';
import { compareSemver, isCoreVersionCompatible } from './validation';

const STORE_REGISTRIES_KEY = 'store.registries';
const REGISTRY_TIMEOUT_MS = 8000;
/** The code of a plugin may weigh several megabytes, on a slow connection. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

export type PluginModuleLoader = (sourceBytes: Uint8Array, manifestHint?: PluginManifest) => Promise<MPlay3rPlugin>;

export interface PluginStoreOptions {
  coreVersion: string;
  initialRegistries?: string[];
  storageBackend?: PluginStorageBackend;
  fetcher?: typeof fetch;
  moduleLoader?: PluginModuleLoader;
  /** Longest wait for the answer of a registry, body included. */
  timeoutMs?: number;
  /** Longest wait for the code of a plugin. */
  downloadTimeoutMs?: number;
}

export interface CatalogRefreshResult {
  items: StoreCatalogItem[];
  errors: Array<{ url: string; message: string }>;
  /** Number of registries which gave a readable catalog. */
  answered?: number;
}

type CatalogEntry = Pick<StoreCatalogItem, 'manifest' | 'registryUrl' | 'registryName' | 'resolvedEntryUrl'>;

/** Default loader, in the file of the saved plugins: it is only needed once a plugin is installed. */
const loadFromBytes: PluginModuleLoader = async bytes => (await import('./bundle-cache')).loadPluginModule(bytes);

/**
 * Integrated Phase 2 Plugin Store client.
 *
 * Connects to the official `jezoock/mPlay3r-addons` JSON registry and any user-added third-party
 * registries, enforces semver `minCoreVersion` compatibility, verifies cryptographic SHA-256
 * digests BEFORE loading any code, lets the page ask the user first, and supports local `.zip` / `.js` plugin imports.
 */
export class PluginStore {
  private readonly coreVersion: string;
  private readonly storageBackend: PluginStorageBackend;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly tools: InstallTools;
  private registryUrls: string[];
  /** Saved list as last read. */
  private savedUrls: string | null = null;
  /** Last readable catalog of each registry, with the rank of its request. */
  private readonly catalogs = new Map<string, { request: number; entries: CatalogEntry[] }>();
  private requests = 0;

  constructor(options: PluginStoreOptions) {
    this.coreVersion = options.coreVersion;
    this.storageBackend = options.storageBackend ?? createDefaultPluginStorage();
    this.fetcher = safeFetcher(options.fetcher);
    this.timeoutMs = options.timeoutMs ?? REGISTRY_TIMEOUT_MS;
    this.tools = {
      coreVersion: options.coreVersion,
      fetcher: this.fetcher,
      moduleLoader: options.moduleLoader ?? loadFromBytes,
      timeoutMs: options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
    };
    this.registryUrls =
      options.initialRegistries && options.initialRegistries.length > 0
        ? Array.from(new Set(options.initialRegistries.filter(isAllowedRemoteUrl)))
        : [DEFAULT_PLUGIN_REGISTRY_URL];
  }

  async getRegistryUrls(): Promise<string[]> {
    await this.loadRegistryUrls();
    return [...this.registryUrls];
  }

  async addRegistryUrl(rawUrl: string): Promise<string[]> {
    await this.loadRegistryUrls();
    const trimmed = rawUrl.trim();
    if (!isAllowedRemoteUrl(trimmed)) {
      throw new Error('Registry URL must use https:// (or http://localhost for local development).');
    }
    if (!this.registryUrls.includes(trimmed)) {
      this.registryUrls = [...this.registryUrls, trimmed];
      await this.persistRegistryUrls();
    }
    return [...this.registryUrls];
  }

  async removeRegistryUrl(rawUrl: string): Promise<string[]> {
    await this.loadRegistryUrls();
    this.registryUrls = this.registryUrls.filter(url => url !== rawUrl);
    await this.persistRegistryUrls();
    return [...this.registryUrls];
  }

  /**
   * Fetches and validates all configured JSON registries at once, deduplicating by plugin id (the first registry of the
   * list wins, whatever the order of the answers). `onProgress` receives the catalog at the start and after each answer.
   * A registry which fails keeps the plugins of its last answer.
   */
  async refreshCatalog(
    installedPlugins: readonly InstalledPluginRecord[] = [],
    onProgress?: (result: CatalogRefreshResult) => void,
  ): Promise<CatalogRefreshResult> {
    await this.loadRegistryUrls();
    const urls = [...this.registryUrls];
    const failures: CatalogRefreshResult['errors'][] = urls.map(() => []);
    let answered = 0;
    const result = (): CatalogRefreshResult => ({
      items: this.buildCatalogItems(installedPlugins),
      errors: failures.flat(),
      answered,
    });

    onProgress?.(result());
    await Promise.all(
      urls.map(async (url, index) => {
        const request = ++this.requests;
        try {
          const parsed = parseRegistryDocument(
            await fetchInTime<unknown>(this.fetcher, url, this.timeoutMs, response => response.json()),
            url,
          );
          if (!parsed.valid || !parsed.registry) {
            throw new Error(parsed.errors.join('; '));
          }
          answered += 1;
          failures[index] = parsed.errors.map(message => ({ url, message }));
          // An older request answering late must not replace a newer catalog.
          if (request > (this.catalogs.get(url)?.request ?? 0)) {
            const registryName = parsed.registry.name;
            const entries = parsed.registry.plugins.flatMap(manifest => {
              const resolvedEntryUrl = resolveRegistryEntryUrl(manifest.entry || '', url);
              return resolvedEntryUrl ? [{ manifest, registryUrl: url, registryName, resolvedEntryUrl }] : [];
            });
            this.catalogs.set(url, { request, entries });
          }
        } catch (error) {
          failures[index] = [{ url, message: error instanceof Error ? error.message : String(error) }];
        }
        onProgress?.(result());
      }),
    );
    return result();
  }

  /**
   * Returns the current catalog enriched with install / active / update status from `PluginHost`. When several registries
   * have a plugin, the one it was installed from wins, then the first of the list.
   */
  buildCatalogItems(installedPlugins: readonly InstalledPluginRecord[] = []): StoreCatalogItem[] {
    const installedById = new Map(installedPlugins.map(rec => [rec.manifest.id, rec]));

    const merged = new Map<string, CatalogEntry>();
    for (const url of this.registryUrls) {
      for (const entry of this.catalogs.get(url)?.entries ?? []) {
        const { id } = entry.manifest;
        if (!merged.has(id) || installedById.get(id)?.registryUrl === url) {
          merged.set(id, entry);
        }
      }
    }

    return Array.from(merged.values(), entry => {
      const installed = installedById.get(entry.manifest.id);
      const compatible = isCoreVersionCompatible(entry.manifest.minCoreVersion, this.coreVersion);
      const updateAvailable = Boolean(installed && compareSemver(entry.manifest.version, installed.manifest.version) > 0);
      const status: StoreCatalogItem['status'] = installed
        ? installed.status === 'active'
          ? 'active'
          : installed.status === 'error'
            ? 'error'
            : 'disabled'
        : 'available';

      return {
        ...entry,
        compatible,
        installedVersion: installed?.manifest.version,
        updateAvailable,
        status,
        ...(installed && installed.registryUrl !== entry.registryUrl ? { sourceChanged: true } : {}),
      };
    });
  }

  /**
   * Downloads, SHA-256 verifies, loads, and installs (or updates) a plugin from a catalog entry. Refuses execution if
   * `minCoreVersion` is incompatible, `sha256` fails, or `options.confirm` does; refuses the plugin if the loaded module
   * is another plugin or version, or declares more permissions than its entry.
   */
  async installFromCatalog(item: StoreCatalogItem, host: PluginHost, options: StoreInstallOptions = {}): Promise<InstalledPluginRecord> {
    return (await import('./install')).installFromCatalog(item, host, options, this.tools);
  }

  /** Imports a local `.zip` package (`manifest.json` + bundle) or standalone `.js`/`.mjs` plugin file. */
  async installFromLocalFile(
    file: { name: string; size?: number; arrayBuffer(): Promise<ArrayBuffer> },
    host: PluginHost,
    options: StoreInstallOptions = {},
  ): Promise<InstalledPluginRecord> {
    return (await import('./install')).installFromLocalFile(file, host, options, this.tools);
  }

  /** Read each time: another player of the page may have changed the saved list. Unchanged, it may lack one that could not be saved. */
  private async loadRegistryUrls(): Promise<void> {
    try {
      const raw = await this.storageBackend.getItem(STORE_REGISTRIES_KEY);
      if (!raw || raw === this.savedUrls) {
        return;
      }
      this.savedUrls = raw;
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((u): u is string => typeof u === 'string' && isAllowedRemoteUrl(u));
        if (valid.length > 0) {
          this.registryUrls = Array.from(new Set(valid));
        }
      }
    } catch {
      // Keep the current list on corrupted JSON.
    }
  }

  private async persistRegistryUrls(): Promise<void> {
    try {
      await this.storageBackend.setItem(STORE_REGISTRIES_KEY, JSON.stringify(this.registryUrls));
    } catch {
      // Ignore storage failures cleanly.
    }
  }
}
