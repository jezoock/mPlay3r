/**
 * Installation of a plugin from a registry or a file. Loaded on demand by the Store.
 *
 * Loading the module of a plugin already runs its code: what has to be checked or accepted comes before.
 */
import { fetchInTime } from './fetch-in-time';
import type { InstallPluginOptions, PluginHost } from './host';
import { PluginIntegrityError, verifySha256 } from './integrity';
import { formatByteSize, isAllowedRemoteUrl } from './registry';
import type { StoreCatalogItem } from './registry';
import type { PluginModuleLoader } from './store';
import { PluginValidationError } from './types';
import type { InstalledPluginRecord, PluginManifest, PluginPermission } from './types';
import { isCoreVersionCompatible, validatePluginManifest } from './validation';

/** Same as the limit of the unpacked content in `local-archive`, which is only loaded to read an archive. */
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

/** What the user has to accept before any code of a plugin runs. */
export interface PluginConsentRequest {
  /** What the plugin announces. Absent for a lone `.js` file: only running it would tell. */
  manifest?: PluginManifest;
  /** The registry which provides the plugin. Absent for a file. */
  registryUrl?: string;
  /** Name of the imported file. */
  fileName?: string;
  /** The code is the one announced by the registry (SHA-256). This says nothing about what it does. */
  verified: boolean;
  /** The plugin which would be replaced. */
  installed?: InstalledPluginRecord;
  /** Permissions which the installed plugin does not have: all of them for a new plugin. */
  newPermissions: PluginPermission[];
  /** The installed plugin comes from elsewhere, or its source is not known. */
  sourceChanged: boolean;
}

export interface StoreInstallOptions {
  /**
   * Asks the user, after the checks and before the code is loaded. Always called for a new plugin and for a file; for an
   * update from a registry, only if it asks for new permissions or comes from another source. Without this function, the
   * page answers for the user.
   */
  confirm?: (request: PluginConsentRequest) => boolean | Promise<boolean>;
}

export interface InstallTools {
  coreVersion: string;
  fetcher: typeof fetch;
  moduleLoader: PluginModuleLoader;
  timeoutMs: number;
}

/** The user refused a plugin: nothing of it has run, nothing has changed. */
export class PluginConsentError extends Error {
  constructor(name: string) {
    super(`"${name}" was not installed: it was not accepted.`);
    this.name = 'PluginConsentError';
  }
}

function assertCompatible({ id, minCoreVersion }: PluginManifest, coreVersion: string): void {
  if (!isCoreVersionCompatible(minCoreVersion, coreVersion)) {
    throw new PluginValidationError([`Plugin "${id}" requires mPlay3r >= ${minCoreVersion} (current: ${coreVersion}).`]);
  }
}

/** Asks if needed, loads the code, then checks that it is what was announced. */
async function acceptAndInstall(
  source: NonNullable<InstallPluginOptions['source']>,
  announced: PluginManifest | undefined,
  fileName: string | undefined,
  host: PluginHost,
  { confirm }: StoreInstallOptions,
  { moduleLoader }: InstallTools,
): Promise<InstalledPluginRecord> {
  const { registryUrl, bytes } = source;
  if (confirm) {
    const installed = announced && host.getPlugin(announced.id);
    const newPermissions = announced?.permissions.filter(perm => !installed?.manifest.permissions.includes(perm)) ?? [];
    const sourceChanged = Boolean(installed && (!registryUrl || installed.registryUrl !== registryUrl));
    if (!installed || sourceChanged || newPermissions.length > 0) {
      const verified = Boolean(registryUrl);
      if (!(await confirm({ manifest: announced, registryUrl, fileName, verified, installed, newPermissions, sourceChanged }))) {
        throw new PluginConsentError(announced?.name ?? fileName ?? '');
      }
    }
  }

  const plugin = await moduleLoader(bytes, announced);
  const { manifest, errors } = validatePluginManifest(plugin.manifest);
  if (!manifest) {
    throw new PluginValidationError(errors);
  }
  if (announced) {
    if (fileName && manifest.id !== announced.id) {
      throw new PluginValidationError([`ZIP entry module id "${manifest.id}" does not match manifest.json id "${announced.id}".`]);
    }
    if (!fileName && (manifest.id !== announced.id || manifest.version !== announced.version)) {
      throw new PluginValidationError([
        `Loaded plugin manifest (${manifest.id}@${manifest.version}) does not match signed registry entry (${announced.id}@${announced.version}).`,
      ]);
    }
    const hidden = manifest.permissions.filter(perm => !announced.permissions.includes(perm));
    if (hidden.length > 0) {
      throw new PluginValidationError([`"${announced.name}" asks for permissions it did not announce: ${hidden.join(', ')}`]);
    }
  }
  // A plugin that takes the place of another one stays disabled if the user had disabled it.
  return host.install(plugin, { replace: true, source, ...(host.getPlugin(manifest.id) ? {} : { enable: true }) });
}

export async function installFromCatalog(
  item: StoreCatalogItem,
  host: PluginHost,
  options: StoreInstallOptions,
  tools: InstallTools,
): Promise<InstalledPluginRecord> {
  const { manifest, registryUrl, resolvedEntryUrl } = item;
  assertCompatible(manifest, tools.coreVersion);
  if (!manifest.sha256) {
    throw new PluginIntegrityError(manifest.id, '64-hex sha256 digest', 'missing');
  }
  if (!isAllowedRemoteUrl(resolvedEntryUrl)) {
    throw new PluginValidationError([`Disallowed plugin bundle URL "${resolvedEntryUrl}"`]);
  }

  const buffer = await fetchInTime(tools.fetcher, resolvedEntryUrl, tools.timeoutMs, response => response.arrayBuffer()).catch(
    (error: unknown) => {
      throw new Error(`Failed to download plugin "${manifest.id}" (${error instanceof Error ? error.message : String(error)}).`);
    },
  );
  const bytes = new Uint8Array(buffer);
  const check = await verifySha256(bytes, manifest.sha256);
  if (!check.ok) {
    throw new PluginIntegrityError(manifest.id, check.expected, check.actual);
  }
  return acceptAndInstall({ origin: 'registry', registryUrl, bytes }, manifest, undefined, host, options, tools);
}

export async function installFromLocalFile(
  file: { name: string; size?: number; arrayBuffer(): Promise<ArrayBuffer> },
  host: PluginHost,
  options: StoreInstallOptions,
  tools: InstallTools,
): Promise<InstalledPluginRecord> {
  // Refused on its size alone: reading it would load all of it in memory.
  if (file.size !== undefined && file.size > MAX_IMPORT_BYTES) {
    throw new Error(
      `"${file.name}" is too large (${formatByteSize(file.size)}): plugin files are limited to ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`,
    );
  }
  const buffer = await file.arrayBuffer();
  const lowerName = file.name.toLowerCase();

  let bytes: Uint8Array;
  let manifest: PluginManifest | undefined;
  if (lowerName.endsWith('.zip')) {
    const { parseLocalPluginZip } = await import('./local-archive');
    ({ entrySource: bytes, manifest } = await parseLocalPluginZip(buffer));
    assertCompatible(manifest, tools.coreVersion);
  } else if (lowerName.endsWith('.js') || lowerName.endsWith('.mjs')) {
    bytes = new Uint8Array(buffer);
  } else {
    throw new PluginValidationError(['Local import supports .zip archives or .js/.mjs ES module bundles.']);
  }
  return acceptAndInstall({ origin: 'local', bytes }, manifest, file.name, host, options, tools);
}
