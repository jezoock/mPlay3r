import type { InstallPluginOptions, PluginHost } from './host';
import { PluginIntegrityError, verifySha256 } from './integrity';
import {
  DEFAULT_PLUGIN_REGISTRY_URL,
  formatByteSize,
  isAllowedRemoteUrl,
  parseRegistryDocument,
  resolveRegistryEntryUrl,
} from './registry';
import type { StoreCatalogItem } from './registry';
import { createDefaultPluginStorage } from './storage';
import type { PluginStorageBackend } from './storage';
import { PluginValidationError } from './types';
import type { InstalledPluginRecord, MPlay3rPlugin, PluginManifest } from './types';
import { compareSemver, isCoreVersionCompatible, validatePluginManifest } from './validation';

const STORE_REGISTRIES_KEY = 'store.registries';
const REGISTRY_TIMEOUT_MS = 8000;
/** Same as the limit of the unpacked content in `local-archive`, which is only loaded to read an archive. */
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

export type PluginModuleLoader = (sourceBytes: Uint8Array, manifestHint?: PluginManifest) => Promise<MPlay3rPlugin>;

export interface PluginStoreOptions {
  coreVersion: string;
  initialRegistries?: string[];
  storageBackend?: PluginStorageBackend;
  fetcher?: typeof fetch;
  moduleLoader?: PluginModuleLoader;
  /** Longest wait for the answer of a registry, body included. */
  timeoutMs?: number;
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
 * digests BEFORE loading any code, and supports local `.zip` / `.js` plugin imports.
 */
export class PluginStore {
  private readonly coreVersion: string;
  private readonly storageBackend: PluginStorageBackend;
  private readonly fetcher: typeof fetch;
  private readonly moduleLoader: PluginModuleLoader;
  private readonly timeoutMs: number;
  private registryUrls: string[];
  /** Saved list as last read. */
  private savedUrls: string | null = null;
  /** Last readable catalog of each registry, with the rank of its request. */
  private readonly catalogs = new Map<string, { request: number; entries: CatalogEntry[] }>();
  private requests = 0;

  constructor(options: PluginStoreOptions) {
    this.coreVersion = options.coreVersion;
    this.storageBackend = options.storageBackend ?? createDefaultPluginStorage();
    const customFetcher = options.fetcher;
    this.fetcher = (input, init) =>
      customFetcher && customFetcher !== globalThis.fetch ? customFetcher(input, init) : globalThis.fetch(input, init);
    this.moduleLoader = options.moduleLoader ?? loadFromBytes;
    this.timeoutMs = options.timeoutMs ?? REGISTRY_TIMEOUT_MS;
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
          const parsed = parseRegistryDocument(await this.fetchRegistry(url), url);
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

  /** The JSON of a registry. The request is aborted if the whole answer does not arrive in time. */
  private async fetchRegistry(url: string): Promise<unknown> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`No answer after ${this.timeoutMs / 1000} s`));
        controller.abort();
      }, this.timeoutMs);
    });
    const request = async () => {
      const response = await this.fetcher(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return (await response.json()) as unknown;
    };
    try {
      // The race also covers a fetcher which ignores the signal.
      return await Promise.race([deadline, request()]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Returns the current catalog enriched with install / active / update status from `PluginHost`. */
  buildCatalogItems(installedPlugins: readonly InstalledPluginRecord[] = []): StoreCatalogItem[] {
    const installedById = new Map(installedPlugins.map(rec => [rec.manifest.id, rec]));

    const merged = new Map<string, CatalogEntry>();
    for (const url of this.registryUrls) {
      for (const entry of this.catalogs.get(url)?.entries ?? []) {
        if (!merged.has(entry.manifest.id)) {
          merged.set(entry.manifest.id, entry);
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
      };
    });
  }

  /**
   * Downloads, SHA-256 verifies, loads, and installs (or updates) a plugin from a catalog entry.
   * Refuses execution if `minCoreVersion` is incompatible, `sha256` fails, or the loaded module
   * tries to substitute a different plugin id or version.
   */
  async installFromCatalog(item: StoreCatalogItem, host: PluginHost): Promise<InstalledPluginRecord> {
    const manifest = item.manifest;
    if (!isCoreVersionCompatible(manifest.minCoreVersion, this.coreVersion)) {
      throw new PluginValidationError([
        `Plugin "${manifest.id}" requires mPlay3r >= ${manifest.minCoreVersion} (current: ${this.coreVersion}).`,
      ]);
    }
    if (!manifest.sha256) {
      throw new PluginIntegrityError(manifest.id, '64-hex sha256 digest', 'missing');
    }
    if (!isAllowedRemoteUrl(item.resolvedEntryUrl)) {
      throw new PluginValidationError([`Disallowed plugin bundle URL "${item.resolvedEntryUrl}"`]);
    }

    const response = await this.fetcher(item.resolvedEntryUrl);
    if (!response.ok) {
      throw new Error(`Failed to download plugin "${manifest.id}" (HTTP ${response.status}).`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());

    // Cryptographic SHA-256 verification BEFORE any module evaluation or import.
    const check = await verifySha256(bytes, manifest.sha256);
    if (!check.ok) {
      throw new PluginIntegrityError(manifest.id, check.expected, check.actual);
    }

    const loaded = await this.moduleLoader(bytes, manifest);
    const loadedCheck = validatePluginManifest(loaded.manifest);
    if (!loadedCheck.valid || !loadedCheck.manifest) {
      throw new PluginValidationError(loadedCheck.errors);
    }
    if (loadedCheck.manifest.id !== manifest.id || loadedCheck.manifest.version !== manifest.version) {
      throw new PluginValidationError([
        `Loaded plugin manifest (${loadedCheck.manifest.id}@${loadedCheck.manifest.version}) does not match signed registry entry (${manifest.id}@${manifest.version}).`,
      ]);
    }

    return this.installLoaded(loaded, manifest.id, { origin: 'registry', bytes }, host);
  }

  /** Imports a local `.zip` package (`manifest.json` + bundle) or standalone `.js`/`.mjs` plugin file. */
  async installFromLocalFile(
    file: { name: string; size?: number; arrayBuffer(): Promise<ArrayBuffer> },
    host: PluginHost,
  ): Promise<InstalledPluginRecord> {
    // Refused on its size alone: reading it would load all of it in memory.
    if (file.size !== undefined && file.size > MAX_IMPORT_BYTES) {
      throw new Error(
        `"${file.name}" is too large (${formatByteSize(file.size)}): plugin files are limited to ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`,
      );
    }
    const rawBuffer = await file.arrayBuffer();
    const lowerName = file.name.toLowerCase();

    let sourceBytes: Uint8Array;
    let expectedManifest: PluginManifest | undefined;

    if (lowerName.endsWith('.zip')) {
      const { parseLocalPluginZip } = await import('./local-archive');
      const extracted = await parseLocalPluginZip(rawBuffer);
      sourceBytes = extracted.entrySource;
      expectedManifest = extracted.manifest;
    } else if (lowerName.endsWith('.js') || lowerName.endsWith('.mjs')) {
      sourceBytes = new Uint8Array(rawBuffer);
    } else {
      throw new PluginValidationError(['Local import supports .zip archives or .js/.mjs ES module bundles.']);
    }

    const loaded = await this.moduleLoader(sourceBytes, expectedManifest);
    const check = validatePluginManifest(loaded.manifest);
    if (!check.valid || !check.manifest) {
      throw new PluginValidationError(check.errors);
    }
    if (expectedManifest && check.manifest.id !== expectedManifest.id) {
      throw new PluginValidationError([
        `ZIP entry module id "${check.manifest.id}" does not match manifest.json id "${expectedManifest.id}".`,
      ]);
    }

    return this.installLoaded(loaded, check.manifest.id, { origin: 'local', bytes: sourceBytes }, host);
  }

  /** A plugin that takes the place of another one stays disabled if the user had disabled it. */
  private installLoaded(
    loaded: MPlay3rPlugin,
    id: string,
    source: InstallPluginOptions['source'],
    host: PluginHost,
  ): Promise<InstalledPluginRecord> {
    return host.install(loaded, { replace: true, source, ...(host.getPlugin(id) ? {} : { enable: true }) });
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
