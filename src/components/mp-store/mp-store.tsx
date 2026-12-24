import { Component, Element, Event, EventEmitter, h, Host, Prop, State } from '@stencil/core';
import type { PluginHost } from '../../plugins/host';
import { DEFAULT_PLUGIN_REGISTRY_URL, describePluginSource, filterStoreCatalog, formatByteSize } from '../../plugins/registry';
import type { StoreInstallOptions } from '../../plugins/install';
import type { StoreCatalogItem } from '../../plugins/registry';
import { PluginStore } from '../../plugins/store';
import type { CatalogRefreshResult } from '../../plugins/store';
import type { InstalledPluginRecord, PluginCategory, PluginDisposer } from '../../plugins/types';
import { CORE_VERSION } from '../../core/internal';

const STORE_CATEGORIES: Array<{ id: PluginCategory | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'source', label: 'Sources' },
  { id: 'broadcast', label: 'Broadcast' },
  { id: 'visualizer', label: 'Visualizers' },
  { id: 'scraper', label: 'Scrapers' },
  { id: 'dsp', label: 'DSP' },
  { id: 'theme', label: 'Themes' },
];

/** One load of the catalog, which may outlive the panel which started it. */
interface CatalogLoad {
  registries: string;
  done: boolean;
  errors: CatalogRefreshResult['errors'];
  /** No registry gave a catalog: the next opening tries again. */
  failed: boolean;
}

/** What a player keeps between two openings of its Store. */
interface Shelf {
  setup: string;
  store: PluginStore;
  load?: CatalogLoad;
  /** Updates the open panel, if any. */
  show?: () => void;
}

/** The whole reason of a failed activation is in the card of the plugin. */
const brief = (reason = 'unknown error') => (reason.length > 160 ? `${reason.slice(0, 160)}…` : reason);

const cardError = (reason?: string) =>
  reason && (
    <p class="mp-store__card-error" tabindex="0">
      {reason}
    </p>
  );

/** By plugin host: each player has its own, and gets a new one after a removal from the page. */
const shelves = new WeakMap<object, Shelf>();

/**
 * Integrated Phase 2 Plugin Store built with dot-stash (`ds-badge`, `ds-icon`, `ds-toggle`, `ds-trigger`).
 * The lazy build only downloads it when the Store is opened; `dist/components` imports it along with the player.
 */
@Component({
  tag: 'mp-store',
  styleUrl: 'mp-store.scss',
})
export class MpStore {
  @Element() el!: HTMLElement;

  @Prop() playerTarget!: string;
  @Prop() pluginHost?: PluginHost;
  @Prop() store?: PluginStore;
  @Prop() registries?: string[];
  @Prop() coreVersion = CORE_VERSION;

  @Event() mpStoreNotify!: EventEmitter<{ message: string; variant?: '' | 'success' | 'warning' | 'error' }>;

  @State() category: PluginCategory | 'all' = 'all';
  @State() searchQuery = '';
  @State() catalogItems: StoreCatalogItem[] = [];
  @State() installedPlugins: InstalledPluginRecord[] = [];
  @State() registryUrls: string[] = [];
  @State() newRegistryUrl = '';
  @State() showRegistries = false;
  @State() expandedId = '';
  @State() loading = false;
  @State() busyPluginId = '';
  @State() errors: CatalogRefreshResult['errors'] = [];

  private shelf?: Shelf;
  private attached = false;
  private unsubscribeHost?: PluginDisposer;
  private localFileInputEl?: HTMLInputElement;
  /** Where the focus goes once an installation is over: the button used is disabled meanwhile, or replaced. */
  private focusArea?: Element | null;

  /** Runs before the first load, then alone each time the player is moved in the page. */
  connectedCallback() {
    this.attached = true;
    this.unsubscribeHost?.();
    this.unsubscribeHost = this.pluginHost?.subscribe(this.syncInstalled);
    if (this.shelf) {
      this.shelf.show = this.showLoad;
    }
    this.showLoad();
  }

  /** Never waits for the network: the panel is displayed first. */
  componentWillLoad() {
    const setup = JSON.stringify([this.coreVersion, this.registries]);
    const key = this.store ?? this.pluginHost ?? this;
    let shelf = shelves.get(key);
    if (shelf?.setup !== setup) {
      const store = this.store ?? new PluginStore({ coreVersion: this.coreVersion, initialRegistries: this.registries });
      shelves.set(key, (shelf = { setup, store }));
    }
    this.shelf = shelf;
    if (this.attached) {
      shelf.show = this.showLoad;
    }
    this.loading = true;
    this.showLoad();
    void this.openCatalog(shelf);
  }

  componentDidRender() {
    if (this.focusArea && !this.busyPluginId) {
      if (document.activeElement === document.body) {
        this.focusArea.querySelector<HTMLElement>('button:enabled, input')?.focus({ preventScroll: true });
      }
      this.focusArea = undefined;
    }
  }

  disconnectedCallback() {
    this.attached = false;
    // An unanswered question is a refusal.
    this.el.querySelector('dialog')?.close();
    this.unsubscribeHost?.();
    if (this.shelf?.show === this.showLoad) {
      this.shelf.show = undefined;
    }
  }

  private syncInstalled = () => {
    this.installedPlugins = this.pluginHost?.getPlugins() ?? [];
    this.catalogItems = this.shelf?.store.buildCatalogItems(this.installedPlugins) ?? [];
  };

  private showLoad = () => {
    const load = this.shelf?.load;
    if (load) {
      this.loading = !load.done;
      this.errors = load.errors;
    }
    this.syncInstalled();
  };

  /** Reuses the last load of the player, still running or not, unless it failed or the registries changed. */
  private async openCatalog(shelf: Shelf) {
    this.registryUrls = await shelf.store.getRegistryUrls();
    const load = shelf.load;
    if (!load || load.registries !== JSON.stringify(this.registryUrls) || load.failed) {
      await this.refresh();
    } else {
      this.showLoad();
    }
  }

  private refresh = async () => {
    const shelf = this.shelf!;
    const load: CatalogLoad = { registries: JSON.stringify(this.registryUrls), done: false, errors: [], failed: false };
    shelf.load = load;
    // Only the last load is displayed, by the panel open at that moment.
    const publish = () => {
      if (shelf.load === load) {
        shelf.show?.();
      }
    };
    publish();
    try {
      const result = await shelf.store.refreshCatalog(this.installedPlugins, partial => {
        load.errors = partial.errors;
        publish();
      });
      load.errors = result.errors;
      load.failed = result.errors.length > 0 && !result.answered;
    } catch (error) {
      load.errors = [{ url: 'Catalog', message: error instanceof Error ? error.message : String(error) }];
      load.failed = true;
    }
    load.done = true;
    publish();
  };

  /** Runs an installation, which asks the user when needed. A refusal is not an error. */
  private async install(id: string, area: Element | null | undefined, run: (options: StoreInstallOptions) => Promise<void>) {
    let refused = false;
    this.busyPluginId = id;
    this.focusArea = area;
    try {
      await run({
        confirm: async request => {
          const { askPluginConsent } = await import('./plugin-consent');
          refused = !this.attached || !(await askPluginConsent(this.el, request));
          return !refused;
        },
      });
    } catch (error) {
      this.mpStoreNotify.emit({
        message: error instanceof Error ? error.message : 'Failed to install plugin.',
        variant: refused ? '' : 'error',
      });
    } finally {
      this.busyPluginId = '';
    }
  }

  private handleInstall = async (item: StoreCatalogItem, event: globalThis.Event) => {
    const { pluginHost } = this;
    if (!pluginHost || this.busyPluginId) {
      return;
    }
    const area = (event.currentTarget as HTMLElement).closest('.mp-store__card-controls');
    await this.install(item.manifest.id, area, async options => {
      const record = await this.shelf!.store.installFromCatalog(item, pluginHost, options);
      if (record.status === 'error') {
        this.mpStoreNotify.emit({
          message: `Installed "${item.manifest.name}" with activation error: ${brief(record.lastError)}`,
          variant: 'warning',
        });
      } else {
        this.mpStoreNotify.emit({
          message: item.updateAvailable
            ? `Updated "${item.manifest.name}" to v${item.manifest.version}`
            : `Installed "${item.manifest.name}" (SHA-256 verified)`,
          variant: 'success',
        });
      }
    });
  };

  private handleToggleEnabled = async (pluginId: string, enabled: boolean) => {
    if (!this.pluginHost) {
      return;
    }
    try {
      if (enabled) {
        const rec = await this.pluginHost.enable(pluginId);
        if (rec.status === 'error') {
          this.mpStoreNotify.emit({ message: brief(rec.lastError || 'Plugin activation failed.'), variant: 'error' });
        }
      } else {
        await this.pluginHost.disable(pluginId);
      }
    } catch (error) {
      this.mpStoreNotify.emit({ message: error instanceof Error ? error.message : 'Toggle failed.', variant: 'error' });
    }
  };

  private handleUninstall = async (pluginId: string, name: string) => {
    if (!this.pluginHost) {
      return;
    }
    await this.pluginHost.uninstall(pluginId);
    this.mpStoreNotify.emit({ message: `Removed "${name}"`, variant: '' });
  };

  private handleLocalImportChange = async (event: globalThis.Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    const { pluginHost } = this;
    if (!file || !pluginHost || this.busyPluginId) {
      return;
    }
    await this.install('__local__', this.el.querySelector('.mp-store__actions'), async options => {
      const record = await this.shelf!.store.installFromLocalFile(file, pluginHost, options);
      const failed = record.status === 'error';
      const imported = `Imported "${record.manifest.name}" v${record.manifest.version}`;
      this.mpStoreNotify.emit({
        message: failed ? `${imported} with activation error: ${brief(record.lastError)}` : imported,
        variant: failed ? 'warning' : 'success',
      });
    });
    input.value = '';
  };

  private handleAddRegistry = async (event: globalThis.Event) => {
    event.preventDefault();
    if (!this.newRegistryUrl.trim()) {
      return;
    }
    try {
      this.registryUrls = await this.shelf!.store.addRegistryUrl(this.newRegistryUrl);
      this.newRegistryUrl = '';
      void this.refresh();
      this.mpStoreNotify.emit({ message: 'Registry added', variant: 'success' });
    } catch (error) {
      this.mpStoreNotify.emit({
        message: error instanceof Error ? error.message : 'Invalid registry URL.',
        variant: 'error',
      });
    }
  };

  private handleRemoveRegistry = async (url: string) => {
    this.registryUrls = await this.shelf!.store.removeRegistryUrl(url);
    await this.refresh();
  };

  render() {
    const filtered = filterStoreCatalog(this.catalogItems, {
      category: this.category,
      query: this.searchQuery,
    });
    const catalogIds = new Set(this.catalogItems.map(item => item.manifest.id));
    const localOnly = this.installedPlugins.filter(rec => !catalogIds.has(rec.manifest.id));
    const problems = this.errors.map(e => `${e.url}: ${e.message}`).join(' · ');
    const unreachable = Boolean(problems) && !this.loading && this.catalogItems.length === 0;
    // Until the first answer, the plugins of a registry cannot be told from the local ones.
    const awaiting = this.loading && this.catalogItems.length === 0;

    return (
      <Host class="mp-store" role="region" aria-label="Plugin Store">
        <input
          class="ds-visually-hidden"
          type="file"
          accept=".zip,.js,.mjs"
          tabindex="-1"
          aria-hidden="true"
          ref={el => (this.localFileInputEl = el as HTMLInputElement)}
          onChange={this.handleLocalImportChange}
        />

        <div class="mp-store__toolbar">
          <div class="mp-store__heading-group">
            <span class="mp-store__heading">Plugin Store</span>
            <ds-badge type="neutral" count={this.installedPlugins.length} />
          </div>

          <div class="mp-store__actions">
            <button
              type="button"
              class="mp-store__btn"
              disabled={Boolean(this.busyPluginId)}
              onClick={() => this.localFileInputEl?.click()}
            >
              <ds-icon type="upload" />
              <span>Import .zip</span>
            </button>

            <button
              type="button"
              class={{ 'mp-store__btn': true, '--active': this.showRegistries }}
              onClick={() => (this.showRegistries = !this.showRegistries)}
            >
              <ds-icon type="plus" />
              <span>Registries</span>
            </button>

            <button type="button" class="mp-store__btn" disabled={this.loading} onClick={this.refresh}>
              <span>{this.loading ? 'Sync…' : 'Refresh'}</span>
            </button>

            <ds-trigger mods="mp-icon" target={this.playerTarget} action="toggleStore" label="Close store">
              <ds-icon type="cancel" />
            </ds-trigger>
          </div>
        </div>

        {this.showRegistries && (
          <div class="mp-store__registries">
            <ul class="mp-store__registry-list">
              {this.registryUrls.map(url => (
                <li class="mp-store__registry-item" key={url}>
                  <span class="mp-store__registry-url" title={url}>
                    {describePluginSource({ registryUrl: url })}
                  </span>
                  {url !== DEFAULT_PLUGIN_REGISTRY_URL && (
                    <button
                      type="button"
                      class="mp-store__icon-btn"
                      aria-label={`Remove registry ${url}`}
                      onClick={() => void this.handleRemoveRegistry(url)}
                    >
                      <ds-icon type="delete" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <form class="mp-store__registry-form" onSubmit={this.handleAddRegistry}>
              <input
                class="mp-store__input"
                type="url"
                placeholder="https://example.com/registry.json"
                value={this.newRegistryUrl}
                aria-label="Add third-party plugin registry URL"
                onInput={event => (this.newRegistryUrl = (event.target as HTMLInputElement).value)}
              />
              <button type="submit" class="mp-store__btn --primary">
                Add
              </button>
            </form>
          </div>
        )}

        <div class="mp-store__filters">
          <div class="mp-store__categories" role="tablist" aria-label="Plugin categories">
            {STORE_CATEGORIES.map(cat => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={this.category === cat.id ? 'true' : 'false'}
                class={{ 'mp-store__chip': true, '--active': this.category === cat.id }}
                onClick={() => (this.category = cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </div>

          <div class="mp-store__search">
            <ds-icon class="mp-store__search-icon" type="search" />
            <input
              class="mp-store__input --search"
              type="search"
              placeholder="Search plugins, permissions, authors…"
              value={this.searchQuery}
              aria-label="Search plugins"
              onInput={event => (this.searchQuery = (event.target as HTMLInputElement).value)}
            />
          </div>
        </div>

        {problems && !unreachable && (
          <p class="mp-store__notice" role="status">
            Registry problem: {problems}
          </p>
        )}

        <div class="mp-store__list">
          {localOnly.map(rec => (
            <article class="mp-store__card" key={`local:${rec.manifest.id}`}>
              <div class="mp-store__card-head">
                <div class="mp-store__card-title-row">
                  <span class="mp-store__card-title">{rec.manifest.name}</span>
                  <ds-badge type="neutral">v{rec.manifest.version}</ds-badge>
                  <ds-badge type="info">{this.loading || rec.registryUrl ? 'Installed' : 'Local'}</ds-badge>
                </div>
                <div class="mp-store__card-controls">
                  <ds-toggle
                    type="switch"
                    checked={rec.status === 'active'}
                    label={`Enable ${rec.manifest.name}`}
                    onToggle={(event: globalThis.Event) => {
                      const detail = (event as CustomEvent<{ checked?: boolean }>).detail;
                      void this.handleToggleEnabled(rec.manifest.id, Boolean(detail?.checked));
                    }}
                  />
                  <button
                    type="button"
                    class="mp-store__icon-btn"
                    aria-label={`Uninstall ${rec.manifest.name}`}
                    onClick={() => void this.handleUninstall(rec.manifest.id, rec.manifest.name)}
                  >
                    <ds-icon type="delete" />
                  </button>
                </div>
              </div>
              <p class="mp-store__card-desc">{rec.manifest.description}</p>
              {cardError(rec.lastError)}
              <span class="mp-store__source">From {describePluginSource(rec)}</span>
            </article>
          ))}

          {unreachable ? (
            <p class="mp-store__empty">Unable to reach registry ({problems}). You can still import a local .zip plugin.</p>
          ) : filtered.length === 0 && (localOnly.length === 0 || awaiting) ? (
            <p class="mp-store__empty">{this.loading ? 'Loading verified catalog…' : 'No matching plugins found.'}</p>
          ) : (
            filtered.map(item => {
              const { manifest } = item;
              const isInstalled = item.status !== 'available';
              const installed = this.installedPlugins.find(rec => rec.manifest.id === manifest.id);
              const source = describePluginSource(item);
              const isBusy = this.busyPluginId === manifest.id;
              const isExpanded = this.expandedId === manifest.id;

              return (
                <article class="mp-store__card" key={manifest.id}>
                  <div class="mp-store__card-head">
                    <div class="mp-store__card-title-row">
                      <span class="mp-store__card-title">{manifest.name}</span>
                      <ds-badge type="neutral">v{manifest.version}</ds-badge>
                      <ds-badge type="neutral">{manifest.category}</ds-badge>
                      <span class="mp-store__size">{formatByteSize(manifest.sizeBytes)}</span>
                    </div>

                    <div class="mp-store__card-controls">
                      {!isInstalled ? (
                        <button
                          type="button"
                          class="mp-store__btn --primary"
                          disabled={!item.compatible || isBusy}
                          onClick={event => void this.handleInstall(item, event)}
                        >
                          <ds-icon type="download" />
                          <span>{isBusy ? 'Verifying…' : 'Install'}</span>
                        </button>
                      ) : (
                        [
                          item.updateAvailable && (
                            <button
                              key="update"
                              type="button"
                              class="mp-store__btn --primary"
                              disabled={!item.compatible || isBusy}
                              onClick={event => void this.handleInstall(item, event)}
                            >
                              <span>{isBusy ? 'Updating…' : `Update v${manifest.version}`}</span>
                            </button>
                          ),
                          <ds-toggle
                            key="toggle"
                            type="switch"
                            checked={item.status === 'active'}
                            label={`Enable ${manifest.name}`}
                            onToggle={(event: globalThis.Event) => {
                              const detail = (event as CustomEvent<{ checked?: boolean }>).detail;
                              void this.handleToggleEnabled(manifest.id, Boolean(detail?.checked));
                            }}
                          />,
                          <button
                            key="remove"
                            type="button"
                            class="mp-store__icon-btn"
                            aria-label={`Uninstall ${manifest.name}`}
                            onClick={() => void this.handleUninstall(manifest.id, manifest.name)}
                          >
                            <ds-icon type="delete" />
                          </button>,
                        ]
                      )}
                    </div>
                  </div>

                  <p class="mp-store__card-desc">{manifest.description}</p>
                  {cardError(installed?.lastError)}

                  <div class="mp-store__card-meta">
                    {!item.compatible && <ds-badge type="warning">Requires mPlay3r ≥ {manifest.minCoreVersion}</ds-badge>}
                    <button
                      type="button"
                      class="mp-store__details-btn"
                      aria-expanded={isExpanded ? 'true' : 'false'}
                      onClick={() => (this.expandedId = isExpanded ? '' : manifest.id)}
                    >
                      {isExpanded ? 'Hide details' : `Permissions (${manifest.permissions.length})`}
                    </button>
                    <span class="mp-store__source">
                      {installed && item.sourceChanged
                        ? `Installed from ${describePluginSource(installed)}${item.updateAvailable ? ` · v${manifest.version} comes from ${source}` : ''}`
                        : `From ${source}`}
                    </span>
                  </div>

                  {isExpanded && (
                    <div class="mp-store__details">
                      <div class="mp-store__perms">
                        {manifest.permissions.length === 0 ? (
                          <ds-badge type="success">Zero permissions required</ds-badge>
                        ) : (
                          manifest.permissions.map(perm => (
                            <ds-badge key={perm} type="info">
                              {perm}
                            </ds-badge>
                          ))
                        )}
                      </div>
                      <div class="mp-store__fingerprint">
                        <span>ID: {manifest.id}</span>
                        {manifest.author && <span> · By {manifest.author}</span>}
                        {manifest.sha256 && <span> · SHA-256: {manifest.sha256.slice(0, 12)}…</span>}
                      </div>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </Host>
    );
  }
}
