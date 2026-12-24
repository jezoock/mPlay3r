import { safeFetcher } from '../core/internal';
import { withoutLocalPaths } from './local-paths';
import {
  createDefaultPluginStorage,
  createScopedPluginStorage,
  loadPluginRegistry,
  loadThemeChoice,
  saveThemeChoice,
  updatePluginRegistry,
} from './storage';
import type { PersistedPluginEntry, PluginStorageBackend } from './storage';
import { PluginPermissionError, PluginValidationError } from './types';
import type {
  InstalledPluginRecord,
  MPlay3rPlugin,
  PluginContext,
  PluginDisposer,
  PluginEventMap,
  PluginHostAdapter,
  PluginManifest,
  PluginOrigin,
  PluginPermission,
  PluginPlaybackApi,
  PluginPlaylistApi,
  PluginProviderKind,
  PluginProviderTypeMap,
  PluginSlotDescriptor,
  PluginSlotName,
  PluginThemeDescriptor,
  RegisteredPluginSlot,
  RegisteredPluginTheme,
  TrackMetadataPatch,
} from './types';
import { isCoreVersionCompatible, validatePluginManifest } from './validation';

/** What one activation of a plugin has registered. Once closed, it accepts nothing more. */
interface PluginActivation {
  disposers: Set<PluginDisposer>;
  closed: boolean;
}

interface ManagedPluginEntry {
  /** Absent as long as the code of a saved plugin is not needed. */
  plugin?: MPlay3rPlugin;
  record: InstalledPluginRecord;
  activation?: PluginActivation;
  /** The choice of the user, which a failure does not change (unlike `record.enabled`). */
  wanted: boolean;
  /** Brought back by `restore()`: gives way to a plugin of the page. */
  restored?: boolean;
  /** Provided by the page: its state is saved, never its code. */
  fromPage?: boolean;
}

/** The operations of one plugin id, which run one after the other. */
interface PluginLane {
  tail: Promise<unknown>;
  /** Counts the requests to stop the plugin: an activation asked before the last one is void. */
  stops: number;
  abandon?: () => void;
}

/**
 * Why a plugin starts: `asked` by the user, who installs or enables it, and then sees its theme; `restored` from the last
 * session; `provided` by the page, or updated. The last two never replace the interface chosen by the user.
 */
type StartReason = 'asked' | 'restored' | 'provided';

/** Tells whether nothing has asked to stop the plugin since the operation was requested. */
type StillWanted = () => boolean;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type ChangeListener = () => void;

export interface InstallPluginOptions {
  /** Override whether to activate on install (defaults to persisted state if known, else `true`). */
  enable?: boolean;
  /**
   * Takes the place of an installed plugin of the same id, enabled or disabled like it. If the new one does not start, the
   * old one comes back and the installation fails.
   */
  replace?: boolean;
  /** The code of the plugin, kept for the next start. Without it, the page provides the plugin at each start. */
  source?: { origin: Exclude<PluginOrigin, 'host'>; registryUrl?: string; bytes: Uint8Array };
}

/** Saved code of one version of a plugin. */
export interface PluginBundle {
  id: string;
  version: string;
  sha256: string;
  origin?: PluginOrigin;
  bytes: Uint8Array;
}

/** Where the code of the installed plugins is kept. */
export interface PluginBundleBackend {
  get(id: string, sha256: string): Promise<PluginBundle | undefined>;
  put(bundle: PluginBundle): Promise<void>;
  /** Removes every version of a plugin, but the one given. */
  remove(id: string, exceptSha256?: string): Promise<void>;
}

export interface PluginHostOptions {
  /** Keeps the code of the installed plugins for the next start: `true` for IndexedDB. Off by default. */
  bundles?: PluginBundleBackend | boolean;
}

/**
 * Phase 2 plugin runtime host.
 *
 * Enforces declarative manifest validation, semver compatibility, automatic disposer cleanup on disable/uninstall, and
 * error handling per plugin: an error thrown by one is not passed on to mPlay3r or to the others.
 *
 * Permissions describe and limit the API given to a plugin through its `ctx`. They do NOT isolate its code, which runs in
 * the page and can do all that the page can, whatever its manifest says. Only install plugins you trust.
 *
 * Operations on one plugin run one after the other. Asking to stop a plugin does not wait for the end of its activation,
 * which is then cancelled: it may never come.
 */
export class PluginHost {
  private readonly adapter: PluginHostAdapter;
  private readonly storageBackend: PluginStorageBackend;
  private readonly entries = new Map<string, ManagedPluginEntry>();
  private readonly eventListeners: {
    [K in keyof PluginEventMap]: Map<PluginDisposer, { pluginId: string; listener: (payload: PluginEventMap[K]) => void }>;
  } = {
    stateChange: new Map(),
    trackChange: new Map(),
    timeUpdate: new Map(),
    playlistChange: new Map(),
    eqChange: new Map(),
    paletteChange: new Map(),
    error: new Map(),
  };
  private readonly slots = new Map<string, RegisteredPluginSlot>();
  private readonly themes = new Map<string, RegisteredPluginTheme>();
  private readonly providers: {
    [K in PluginProviderKind]: Map<string, { pluginId: string; provider: PluginProviderTypeMap[K] }>;
  } = {
    radio: new Map(),
    'media-source': new Map(),
  };
  private readonly changeListeners = new Set<ChangeListener>();
  private readonly lanes = new Map<string, PluginLane>();
  /** Activations still running, so that a plugin is never activated twice at the same time. */
  private readonly unfinished = new WeakMap<MPlay3rPlugin, Promise<unknown>>();
  /** Ids the page has provided, maybe before the saved plugins are back: those are not restored. */
  private readonly pageIds = new Set<string>();
  private readonly bundles: PluginBundleBackend | boolean;
  private readonly failedRestores: string[] = [];
  private restoring?: Promise<void>;
  private destroyed = false;
  private activeThemeKey: string | null = null;
  /** The choice of the user, kept between sessions; `undefined` before any choice. Its theme may be missing. */
  private themeChoice: string | null | undefined;
  private readonly themeChoiceLoaded: Promise<void>;
  /** Plugins starting while the interface is already chosen: what they ask about themes is ignored. */
  private readonly quietStarts = new Set<string>();

  constructor(
    adapter: PluginHostAdapter,
    storageBackend: PluginStorageBackend = createDefaultPluginStorage(),
    options: PluginHostOptions = {},
  ) {
    this.adapter = adapter;
    this.storageBackend = storageBackend;
    this.bundles = options.bundles ?? false;
    this.themeChoiceLoaded = loadThemeChoice(storageBackend).then(choice => {
      // The user may have chosen meanwhile.
      if (this.themeChoice === undefined) {
        this.themeChoice = choice;
      }
    });
  }

  /** Subscribes to host registry, slot, theme, or provider changes (used by `<mplay3r-app>` to re-render). */
  subscribe(listener: ChangeListener): PluginDisposer {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Installs and validates a plugin, optionally activating it right away. */
  async install(plugin: MPlay3rPlugin, options: InstallPluginOptions = {}): Promise<InstalledPluginRecord> {
    const manifest = this.checkPlugin(plugin);
    const { id } = manifest;
    const { source } = options;
    this.assertAlive();
    if (!source) {
      this.pageIds.add(id);
    }
    if (options.replace || this.entries.get(id)?.restored) {
      this.interrupt(id);
    }

    return this.enqueue(id, async stillWanted => {
      const previous = this.entries.get(id);
      if (previous && !options.replace && !previous.restored) {
        throw new PluginValidationError([`Plugin "${id}" is already installed`]);
      }
      const saved = (await loadPluginRegistry(this.storageBackend))[id];
      const wanted = options.enable ?? previous?.wanted ?? saved?.enabled ?? true;
      await this.themeChoiceLoaded;
      const canGoBack = options.replace && previous?.wanted && previous.record.status !== 'error';
      if (previous) {
        await this.stop(previous);
      }

      const entry: ManagedPluginEntry = {
        plugin,
        record: {
          manifest,
          status: wanted ? 'installed' : 'disabled',
          enabled: wanted,
          origin: source?.origin ?? 'host',
          registryUrl: source?.registryUrl,
        },
        wanted,
        fromPage: !source || !this.bundles,
      };
      this.entries.set(id, entry);
      this.notifyChange();
      if (wanted) {
        await this.activate(entry, stillWanted, source && !previous ? 'asked' : 'provided');
      }
      const { lastError } = entry.record;
      if (entry.record.status === 'error' && previous && canGoBack) {
        this.entries.set(id, previous);
        await this.activate(previous, stillWanted, 'provided');
        this.notifyChange();
        throw new Error(
          `"${manifest.name}" v${manifest.version} did not start (${lastError}): v${previous.record.manifest.version} was kept.`,
        );
      }

      this.notifyChange();
      if (source && this.bundles) {
        await this.saveCode(manifest, source, { enabled: wanted, error: lastError });
      } else {
        const { enable } = options;
        await this.saveState(entry, { error: lastError, ...(enable === undefined ? {} : { enabled: enable }) });
      }
      return this.cloneRecord(entry.record);
    });
  }

  /**
   * Brings back the plugins installed from the Store or a file, once, after the player is displayed. Needs `bundles`.
   * A plugin that cannot start is in error, without any effect on the others.
   */
  restore(): Promise<void> {
    return (this.restoring ??= this.bundles && !this.destroyed ? this.restoreSaved() : Promise.resolve());
  }

  /** Activates an installed plugin with a fresh permission-gated context. Errors are isolated per plugin. */
  async enable(pluginId: string): Promise<InstalledPluginRecord> {
    this.assertAlive();
    return this.enqueue(pluginId, async stillWanted => {
      const entry = this.getEntry(pluginId);
      if (entry.record.status !== 'active') {
        entry.wanted = true;
        await this.activate(entry, stillWanted);
        this.notifyChange();
        if (stillWanted()) {
          await this.saveState(entry, { enabled: true, error: entry.record.lastError });
        }
      }
      return this.cloneRecord(entry.record);
    });
  }

  /** Deactivates a plugin and unconditionally releases all its listeners, UI slots, themes, and providers. */
  async disable(pluginId: string): Promise<InstalledPluginRecord> {
    this.interrupt(pluginId);
    return this.enqueue(pluginId, async () => {
      const entry = this.getEntry(pluginId);
      entry.record.lastError = undefined;
      await this.stop(entry);
      entry.record.status = 'disabled';
      entry.record.enabled = false;
      entry.wanted = false;
      this.notifyChange();
      await this.saveState(entry, { enabled: false, error: undefined });
      return this.cloneRecord(entry.record);
    });
  }

  /** Deactivates and completely removes a plugin from the host and persisted registry, with its saved code. */
  async uninstall(pluginId: string): Promise<boolean> {
    this.interrupt(pluginId);
    return this.enqueue(pluginId, async () => {
      const entry = this.entries.get(pluginId);
      if (!entry) {
        return false;
      }
      await this.stop(entry);
      this.entries.delete(pluginId);
      this.notifyChange();

      let hasCode = false;
      await updatePluginRegistry(this.storageBackend, registry => {
        hasCode = Boolean(registry[pluginId]?.sha256);
        delete registry[pluginId];
      });
      if (hasCode && this.bundles) {
        try {
          const { cache, bundles } = await this.openCache();
          await cache.prunePluginBundles(this.storageBackend, bundles, pluginId);
        } catch {
          // Code without a registry entry never runs, and the next installation of the plugin clears it.
        }
      }
      return true;
    });
  }

  /** Dispatches a player event to every subscribed plugin, isolating listener errors individually. */
  emitPlayerEvent<K extends keyof PluginEventMap>(event: K, payload: PluginEventMap[K]): void {
    const map = this.eventListeners[event];
    for (const sub of Array.from(map.values())) {
      try {
        sub.listener(payload);
      } catch (error) {
        const entry = this.entries.get(sub.pluginId);
        if (entry) {
          entry.record.lastError = error instanceof Error ? error.message : String(error);
        }
      }
    }
  }

  getPlugins(): InstalledPluginRecord[] {
    return Array.from(this.entries.values(), entry => this.cloneRecord(entry.record));
  }

  getPlugin(pluginId: string): InstalledPluginRecord | undefined {
    const entry = this.entries.get(pluginId);
    return entry ? this.cloneRecord(entry.record) : undefined;
  }

  getSlots(slotName?: Exclude<PluginSlotName, 'theme-root'>): RegisteredPluginSlot[] {
    const all = Array.from(this.slots.values());
    return slotName ? all.filter(s => s.slot === slotName) : all;
  }

  getThemes(): RegisteredPluginTheme[] {
    return Array.from(this.themes.values());
  }

  getActiveTheme(): RegisteredPluginTheme | null {
    return this.activeThemeKey ? (this.themes.get(this.activeThemeKey) ?? null) : null;
  }

  /** Changes the interface, and keeps it for the next start. A plugin which is starting does not undo the choice of the user. */
  setActiveTheme(themeKey: string | null): void {
    const starting = Array.from(this.themes.values()).some(
      theme => this.quietStarts.has(theme.pluginId) && (themeKey === null || themeKey === theme.key),
    );
    if (!starting) {
      this.chooseTheme(themeKey);
    } else if (this.themeChoice === undefined) {
      this.showTheme(themeKey);
    }
  }

  /** The same for the user, whatever the plugins are doing. */
  chooseTheme(themeKey: string | null): void {
    if (themeKey === null || this.themes.has(themeKey)) {
      this.themeChoice = themeKey;
      void saveThemeChoice(this.storageBackend, themeKey);
      this.showTheme(themeKey);
    }
  }

  private showTheme(themeKey: string | null): void {
    this.activeThemeKey = themeKey;
    this.notifyChange();
  }

  getProviders<K extends PluginProviderKind>(kind: K): PluginProviderTypeMap[K][] {
    return Array.from(this.providers[kind].values(), item => item.provider);
  }

  /** Cleanly disables all active plugins when the host player unmounts. Their saved state does not change. */
  async destroy(): Promise<void> {
    this.destroyed = true;
    this.changeListeners.clear();
    for (const id of this.lanes.keys()) {
      this.interrupt(id);
    }
    await Promise.all(
      Array.from(this.entries.values(), async entry => {
        await this.stop(entry);
        entry.record.status = 'disabled';
      }),
    );
  }

  private assertAlive(): void {
    if (this.destroyed) {
      throw new Error('This player has left the page.');
    }
  }

  private getEntry(pluginId: string): ManagedPluginEntry {
    const entry = this.entries.get(pluginId);
    if (!entry) {
      throw new Error(`Plugin "${pluginId}" is not installed.`);
    }
    return entry;
  }

  /** Validates a plugin before anything of it runs in the player, and returns its clean manifest. */
  private checkPlugin(plugin: MPlay3rPlugin): PluginManifest {
    if (!plugin || typeof plugin.activate !== 'function') {
      throw new PluginValidationError(['Plugin must expose an activate(ctx) function']);
    }
    const { manifest, errors } = validatePluginManifest(plugin.manifest);
    if (!manifest) {
      throw new PluginValidationError(errors);
    }
    if (!isCoreVersionCompatible(manifest.minCoreVersion, this.adapter.coreVersion)) {
      throw new PluginValidationError([
        `Plugin "${manifest.id}" requires mPlay3r >= ${manifest.minCoreVersion} (current: ${this.adapter.coreVersion})`,
      ]);
    }
    return manifest;
  }

  private getLane(pluginId: string): PluginLane {
    let lane = this.lanes.get(pluginId);
    if (!lane) {
      lane = { tail: Promise.resolve(), stops: 0 };
      this.lanes.set(pluginId, lane);
    }
    return lane;
  }

  /** Runs an operation once the previous ones on the same plugin are over. */
  private enqueue<T>(pluginId: string, operation: (stillWanted: StillWanted) => Promise<T>): Promise<T> {
    const lane = this.getLane(pluginId);
    const { stops } = lane;
    const result = lane.tail.then(() => operation(() => lane.stops === stops));
    lane.tail = result.catch(() => undefined);
    return result;
  }

  /** Cancels the activations of a plugin asked until now, without waiting for them. */
  private interrupt(pluginId: string): void {
    const lane = this.getLane(pluginId);
    lane.stops += 1;
    lane.abandon?.();
  }

  /** Activates a plugin, after loading its saved code if needed. Never fails: the outcome is in the record. */
  private async activate(entry: ManagedPluginEntry, stillWanted: StillWanted, reason: StartReason = 'asked'): Promise<void> {
    if (!stillWanted()) {
      return;
    }
    const { record } = entry;
    const { id } = record.manifest;
    const lane = this.getLane(id);
    const activation: PluginActivation = { disposers: new Set(), closed: false };
    entry.activation = activation;
    const abandoned = new Promise<boolean>(resolve => {
      lane.abandon = () => {
        activation.closed = true;
        resolve(false);
      };
    });

    /** Resolves to whether the plugin is active; undoes an activation that ends too late. */
    const start = async (): Promise<boolean> => {
      if (!entry.plugin) {
        const { cache, bundles } = await this.openCache();
        const plugin = await cache.loadSavedPlugin(this.storageBackend, bundles, id);
        const manifest = this.checkPlugin(plugin);
        if (manifest.id !== id) {
          throw new Error(`The saved code of "${id}" is that of "${manifest.id}".`);
        }
        // The permissions are those of the verified code.
        record.manifest = manifest;
        entry.plugin = plugin;
      }
      const { plugin } = entry;
      await this.unfinished.get(plugin);
      if (activation.closed) {
        return false;
      }
      await plugin.activate(this.createContext(record.manifest, activation, reason));
      if (activation.closed) {
        await plugin.deactivate?.();
        return false;
      }
      return true;
    };

    if (reason !== 'asked') {
      this.quietStarts.add(id);
    }
    const work = start();
    try {
      if (await Promise.race([work, abandoned])) {
        record.status = 'active';
        record.enabled = true;
        record.lastError = undefined;
        if (this.destroyed) {
          await this.stop(entry);
          record.status = 'disabled';
        }
      } else {
        this.release(entry);
        if (entry.plugin) {
          this.unfinished.set(
            entry.plugin,
            work.catch(() => undefined),
          );
        }
      }
    } catch (error) {
      this.release(entry);
      record.status = 'error';
      record.enabled = false;
      record.lastError = errorText(error);
    } finally {
      this.quietStarts.delete(id);
      lane.abandon = undefined;
    }
  }

  /** Deactivates a plugin if it is active, and frees all it has registered. */
  private async stop(entry: ManagedPluginEntry): Promise<void> {
    if (entry.record.status === 'active') {
      entry.record.status = 'installed';
      try {
        await entry.plugin?.deactivate?.();
      } catch (error) {
        entry.record.lastError = errorText(error);
      }
    }
    this.release(entry);
  }

  private async restoreSaved(): Promise<void> {
    await this.themeChoiceLoaded;
    const registry = Object.entries(await loadPluginRegistry(this.storageBackend)).filter(([, saved]) => saved.origin !== 'host');
    if (registry.length === 0) {
      return;
    }
    let paused = false;
    const nextFrame = globalThis.requestAnimationFrame;
    if (nextFrame) {
      // Lets the browser display the player first. The delay is for hidden pages, which have no frames.
      await new Promise<void>(resolve => {
        setTimeout(resolve, 1000);
        nextFrame(() => setTimeout(resolve));
      });
      if (registry.some(([, saved]) => saved.enabled)) {
        paused = await this.openCache().then(
          ({ cache }) => cache.hasFrozenAtStart(this.storageBackend),
          () => false,
        );
      }
    }
    if (paused) {
      void this.adapter.notify(
        'The player froze while starting its plugins: they are paused. Remove the faulty one in the Store.',
        'warning',
      );
    }
    await Promise.all(
      registry.map(([id, saved]) =>
        this.enqueue(id, stillWanted => this.restorePlugin(id, saved, stillWanted, paused)).catch(() => {
          // One plugin never prevents the others from starting.
        }),
      ),
    );
  }

  /** `paused` only lists the plugin, disabled until the next start. */
  private async restorePlugin(id: string, saved: PersistedPluginEntry, stillWanted: StillWanted, paused: boolean): Promise<void> {
    if (this.destroyed || this.pageIds.has(id) || this.entries.has(id)) {
      return;
    }
    const { version, origin, registryUrl } = saved;
    const enabled = saved.enabled && !paused;
    const manifest = saved.manifest ?? { id, name: id, version, description: 'Saved plugin', category: 'source', permissions: [] };
    const entry: ManagedPluginEntry = {
      record: { manifest, status: enabled ? 'installed' : 'disabled', enabled, origin, registryUrl },
      wanted: saved.enabled,
      restored: true,
    };
    this.entries.set(id, entry);
    this.notifyChange();
    if (enabled) {
      await this.activate(entry, stillWanted, 'restored');
      this.notifyChange();
    }
    const { lastError } = entry.record;
    if (!stillWanted() || !enabled) {
      return;
    }
    if (lastError !== saved.error) {
      await this.saveState(entry, { error: lastError });
    }
    // Plugins of the previous format may come from the page, which provides them a little later.
    if (lastError && saved.sha256) {
      this.failedRestores.push(manifest.name);
      const names = this.failedRestores.join(', ');
      await this.adapter.notify(`Unable to start ${names}: ${this.failedRestores.length > 1 ? 'see the Store' : lastError}`, 'warning');
    }
  }

  private async openCache() {
    const cache = await import('./bundle-cache');
    return { cache, bundles: typeof this.bundles === 'object' ? this.bundles : cache.indexedDbBundles };
  }

  /** Saves an installed plugin with its code. A failure is only shown: the plugin works until the next start. */
  private async saveCode(
    manifest: PluginManifest,
    source: NonNullable<InstallPluginOptions['source']>,
    state: Pick<PersistedPluginEntry, 'enabled' | 'error'>,
  ): Promise<void> {
    try {
      const { cache, bundles } = await this.openCache();
      const { bytes, ...from } = source;
      await cache.savePluginBundle(this.storageBackend, bundles, manifest, bytes, { ...state, version: manifest.version, ...from });
    } catch (error) {
      // After the message of the installation itself, which would hide this one.
      setTimeout(() => {
        void this.adapter.notify(
          `"${manifest.name}" v${manifest.version} will not be kept after this session: ${errorText(error)}`,
          'warning',
        );
      });
    }
  }

  /** Changes the saved state of a plugin, unless it was removed meanwhile from another player or tab. */
  private saveState(entry: ManagedPluginEntry, state: Partial<PersistedPluginEntry>): Promise<void> {
    const { id, version } = entry.record.manifest;
    return updatePluginRegistry(this.storageBackend, registry => {
      const saved = registry[id];
      if (saved?.sha256 || (saved && !entry.fromPage)) {
        registry[id] = { ...saved, ...state };
      } else if (entry.fromPage) {
        registry[id] = { enabled: saved?.enabled ?? entry.wanted, version, origin: 'host', ...state };
      }
    });
  }

  private createContext(declared: PluginManifest, activation: PluginActivation, reason: StartReason): PluginContext {
    const manifest: Readonly<PluginManifest> = Object.freeze({
      ...declared,
      permissions: [...declared.permissions],
    });
    const pluginId = manifest.id;
    const permSet = new Set<PluginPermission>(manifest.permissions);

    const requirePerm = (perm: PluginPermission): void => {
      if (!permSet.has(perm)) {
        throw new PluginPermissionError(pluginId, perm);
      }
    };

    const visible = permSet.has('track-metadata') ? <T extends object>(payload: T) => payload : withoutLocalPaths;

    const track = (disposer: PluginDisposer): PluginDisposer => {
      let called = false;
      const wrapped: PluginDisposer = () => {
        if (called) return;
        called = true;
        activation.disposers.delete(wrapped);
        disposer();
      };
      activation.disposers.add(wrapped);
      return wrapped;
    };
    /** A plugin that was stopped registers nothing any more. */
    const nothing: PluginDisposer = () => undefined;

    const playback: PluginPlaybackApi = {
      play: async () => {
        requirePerm('playback-control');
        await this.adapter.playback.play();
      },
      pause: async () => {
        requirePerm('playback-control');
        await this.adapter.playback.pause();
      },
      togglePlay: async () => {
        requirePerm('playback-control');
        await this.adapter.playback.togglePlay();
      },
      stop: async () => {
        requirePerm('playback-control');
        await this.adapter.playback.stop();
      },
      next: async () => {
        requirePerm('playback-control');
        await this.adapter.playback.next();
      },
      previous: async () => {
        requirePerm('playback-control');
        await this.adapter.playback.previous();
      },
      seek: async (seconds: number) => {
        requirePerm('playback-control');
        await this.adapter.playback.seek(seconds);
      },
      setVolume: async (volume: number) => {
        requirePerm('playback-control');
        await this.adapter.playback.setVolume(volume);
      },
      setPlaybackRate: async (rate: number) => {
        requirePerm('playback-control');
        await this.adapter.playback.setPlaybackRate?.(rate);
      },
      getPlaybackRate: () => this.adapter.playback.getPlaybackRate?.() ?? 1,
      getStatus: () => this.adapter.playback.getStatus(),
    };

    const playlist: PluginPlaylistApi = {
      addTracks: async (inputs, autoplayIfEmpty = false) => {
        requirePerm('playlist-write');
        return this.adapter.playlist.addTracks(inputs, autoplayIfEmpty);
      },
      removeTrack: async (id: string) => {
        requirePerm('playlist-write');
        await this.adapter.playlist.removeTrack(id);
      },
      clearPlaylist: async () => {
        requirePerm('playlist-write');
        await this.adapter.playlist.clearPlaylist();
      },
    };

    const storage = createScopedPluginStorage(pluginId, this.storageBackend, () => requirePerm('storage'));

    return {
      manifest,
      playerTarget: this.adapter.getPlayerTarget(),
      coreVersion: this.adapter.coreVersion,
      playback,
      playlist,
      storage,
      getState: () => visible(this.adapter.getState()),
      on: <K extends keyof PluginEventMap>(event: K, listener: (payload: PluginEventMap[K]) => void): PluginDisposer => {
        if (activation.closed) {
          return nothing;
        }
        const bucket = this.eventListeners[event];
        const token: PluginDisposer = () => {
          bucket.delete(token);
        };
        bucket.set(token, { pluginId, listener: payload => listener(visible(payload)) });
        return track(token);
      },
      updateTrackMetadata: async (trackId: string, patch: TrackMetadataPatch) => {
        requirePerm('track-metadata');
        return this.adapter.updateTrackMetadata(trackId, patch);
      },
      getAudioAnalyser: async () => {
        requirePerm('audio-analyser');
        return this.adapter.getAudioAnalyser();
      },
      getAudioContext: async () => {
        requirePerm('audio-context');
        return this.adapter.getAudioContext();
      },
      fetch: async (input: string | URL, init?: RequestInit) => {
        requirePerm('network');
        return safeFetcher(this.adapter.fetcher)(input, init);
      },
      registerSlot: (slot: PluginSlotDescriptor): PluginDisposer => {
        requirePerm('ui-slot');
        if (activation.closed) {
          return nothing;
        }
        const key = `${pluginId}:${slot.id}`;
        this.slots.set(key, { ...slot, pluginId, key });
        this.notifyChange();
        return track(() => {
          if (this.slots.delete(key)) {
            this.notifyChange();
          }
        });
      },
      registerTheme: (theme: PluginThemeDescriptor): PluginDisposer => {
        requirePerm('theme');
        if (activation.closed) {
          return nothing;
        }
        const key = `${pluginId}:${theme.id}`;
        this.themes.set(key, { ...theme, pluginId, key });
        // Without a choice of the user, the theme of the last plugin installed is used; saved ones start in any order.
        const order = Array.from(this.entries.keys());
        const active = this.getActiveTheme();
        if (reason === 'asked') {
          this.chooseTheme(key);
        } else if (
          this.themeChoice === undefined
            ? reason === 'provided' || !active || order.indexOf(active.pluginId) <= order.indexOf(pluginId)
            : this.themeChoice === key
        ) {
          this.showTheme(key);
        } else {
          this.notifyChange();
        }
        return track(() => {
          if (this.themes.delete(key)) {
            if (this.activeThemeKey === key) {
              this.activeThemeKey = null;
            }
            this.notifyChange();
          }
        });
      },
      registerProvider: <K extends PluginProviderKind>(kind: K, provider: PluginProviderTypeMap[K]): PluginDisposer => {
        if (activation.closed) {
          return nothing;
        }
        const bucket = this.providers[kind];
        const key = `${pluginId}:${provider.id}`;
        bucket.set(key, { pluginId, provider });
        this.notifyChange();
        return track(() => {
          if (bucket.delete(key)) {
            this.notifyChange();
          }
        });
      },
      getProviders: <K extends PluginProviderKind>(kind: K): PluginProviderTypeMap[K][] => this.getProviders(kind),
      notify: (message, variant = '') => this.adapter.notify(message, variant),
    };
  }

  private release({ activation }: ManagedPluginEntry): void {
    if (!activation) {
      return;
    }
    activation.closed = true;
    for (const dispose of Array.from(activation.disposers)) {
      try {
        dispose();
      } catch {
        // Never allow a faulty disposer to leak remaining resources.
      }
    }
    activation.disposers.clear();
  }

  private notifyChange(): void {
    for (const listener of Array.from(this.changeListeners)) {
      try {
        listener();
      } catch {
        // Isolate host UI observer failures.
      }
    }
  }

  private cloneRecord({ manifest, lastError, registryUrl, ...record }: InstalledPluginRecord): InstalledPluginRecord {
    return {
      ...record,
      manifest: {
        ...manifest,
        permissions: [...manifest.permissions],
      },
      ...(registryUrl ? { registryUrl } : {}),
      ...(lastError ? { lastError } : {}),
    };
  }
}
