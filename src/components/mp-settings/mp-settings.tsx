import { Component, Element, h, Host, Prop, State } from '@stencil/core';
import { PALETTES } from '../../core';
import type { DesktopAppInfo, PaletteId, SettingsTab } from '../../core';
import { CORE_VERSION } from '../../core/internal';
import type { PluginHost } from '../../plugins/host';
import type { PluginDisposer, RegisteredPluginSlot } from '../../plugins/types';
import type { PluginMounts } from '../mplay3r-app/plugin-mounts';
import { settingsTabs } from './tabs';

/** What `keyboard.ts` binds. */
const SHORTCUTS = [
  ['Space', 'Play / Pause'],
  ['Z', 'Previous'],
  ['X', 'Play'],
  ['C', 'Pause / Resume'],
  ['V', 'Stop'],
  ['B', 'Next'],
  ['S', 'Shuffle'],
  ['R', 'Repeat'],
  ['M', 'Mute'],
  ['← →', 'Seek 5 s'],
  ['↑ ↓', 'Volume 5%'],
];

/** The windows open in the page, the one on top last: only this one answers to the keyboard. */
const opened = new Set<MpSettings>();

/**
 * The Settings window: the application, the theme, the plugins and the Store. The player renders it while it is open, and
 * closes the `<dialog>` itself before removing it, so that the focus goes back where it was.
 */
@Component({
  tag: 'mp-settings',
  styleUrl: 'mp-settings.scss',
})
export class MpSettings {
  @Element() el!: HTMLElement;

  @Prop() playerTarget!: string;
  @Prop() pluginHost!: PluginHost;
  /** Those of the player, which cleans up the settings of the plugins as soon as it closes the window. */
  @Prop() mounts!: PluginMounts;
  @Prop() tab: SettingsTab = 'general';
  @Prop() allowPlugins = true;
  @Prop() palette?: PaletteId;
  @Prop() showRemaining = false;
  @Prop() playbackRate = 1;
  @Prop() registries?: string[];
  @Prop() desktopInfo?: DesktopAppInfo;

  /** Renewed at each change of the plugins, their themes included. */
  @State() slots: RegisteredPluginSlot[] = [];

  private dialog?: HTMLDialogElement;
  private unsubscribeHost?: PluginDisposer;
  /** A click which only ends outside, as when selecting text, does not close the window. */
  private pressedOutside = false;

  /** Runs before the first load, then alone each time the player is moved in the page. */
  connectedCallback() {
    this.unsubscribeHost?.();
    this.unsubscribeHost = this.pluginHost?.subscribe(this.syncPlugins);
    this.syncPlugins();
    this.open();
  }

  componentDidLoad() {
    this.open();
  }

  disconnectedCallback() {
    opened.delete(this);
    this.listen(removeEventListener);
    this.unsubscribeHost?.();
  }

  private get player() {
    return this.el.closest('mplay3r-app')!;
  }

  private get tabs() {
    return settingsTabs(this.allowPlugins, this.palette);
  }

  private open() {
    if (this.dialog && this.el.isConnected) {
      opened.add(this);
      this.listen(addEventListener);
      // Moved in the page, it is still open but no longer modal.
      this.dialog.removeAttribute('open');
      // The browser would close it together with the question of the Store: `handleKey` closes one at a time.
      this.dialog.setAttribute('closedby', 'none');
      this.dialog.showModal();
      this.focusTab();
    }
  }

  private listen(change: typeof addEventListener) {
    change('keydown', this.handleKey, true);
    change('keyup', this.handleKey, true);
  }

  private focusTab() {
    this.el.querySelector<HTMLElement>('[role=tab][tabindex="0"]')?.focus();
  }

  private syncPlugins = () => {
    this.slots = this.pluginHost?.getSlots('settings') ?? [];
  };

  private close = () => void this.player.toggleSettings();

  /** Keeps the keys away from the shortcuts of the players and of the page, once the controls of the window had them. */
  private handleKey = (event: KeyboardEvent) => {
    const dialog = this.dialog!;
    if (!dialog.open || Array.from(opened).pop() !== this) {
      return;
    }
    if (event.currentTarget === dialog) {
      event.stopPropagation();
    } else if (dialog.contains(event.target as Node)) {
      return;
    } else {
      event.stopImmediatePropagation();
    }
    if (
      event.key === 'Escape' &&
      event.type === 'keydown' &&
      !event.defaultPrevented &&
      !event.isComposing &&
      !dialog.querySelector('dialog[open]')
    ) {
      event.preventDefault();
      this.close();
    }
  };

  private handleTabKey = async (event: KeyboardEvent) => {
    const tabs = this.tabs;
    const index = tabs.findIndex(([id]) => id === this.tab);
    const next = { ArrowLeft: index + tabs.length - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      (event.currentTarget as Element).querySelectorAll<HTMLElement>('[role=tab]')[next % tabs.length].focus();
      await this.showTab(tabs[next % tabs.length][0]);
    }
  };

  private async showTab(tab: SettingsTab) {
    if (tab !== this.tab) {
      await this.player.toggleSettings(tab);
    }
  }

  /** An error stays in the card of its plugin. */
  private mountSlot = async (slot: RegisteredPluginSlot, root: HTMLElement) => {
    root.textContent = '';
    try {
      return await slot.mount(root, this.playerTarget);
    } catch (error) {
      root.textContent = `Unable to show these settings: ${error instanceof Error ? error.message : error}`;
      return undefined;
    }
  };

  private togglePlugin = async (id: string, event: CustomEvent<{ checked?: boolean }>) => {
    const toggle = event.target as HTMLDsToggleElement;
    const record = await this.pluginHost[event.detail.checked ? 'enable' : 'disable'](id).catch(() => undefined);
    // The reason of a failure is in the card.
    toggle.checked = record?.status === 'active';
  };

  private renderChoice(group: string, label: string, checked: boolean, choose: () => void, colors?: string) {
    return (
      <label class="mp-settings__choice">
        <input type="radio" name={this.playerTarget + group} checked={checked} onChange={choose} />
        {colors && <span class="mp-settings__swatch" style={{ background: colors }} />}
        {label}
      </label>
    );
  }

  private renderGeneral() {
    const { player, showRemaining, playbackRate, desktopInfo } = this;
    const toggleTime = () => void player.toggleTimeDisplay();
    return [
      <fieldset class="mp-settings__group">
        <legend class="mp-settings__title">Time display</legend>
        {this.renderChoice('time', 'Elapsed', !showRemaining, toggleTime)}
        {this.renderChoice('time', 'Remaining', showRemaining, toggleTime)}
      </fieldset>,
      <fieldset class="mp-settings__group">
        <legend class="mp-settings__title">Playback speed</legend>
        <input
          type="range"
          min="0.5"
          max="2"
          step="0.05"
          value={playbackRate}
          aria-label="Playback speed"
          aria-valuetext={`${playbackRate}×`}
          onInput={event => void player.setPlaybackRate(Number((event.target as HTMLInputElement).value))}
        />
        {playbackRate}×
      </fieldset>,
      <h3 class="mp-settings__title">Keyboard shortcuts</h3>,
      <dl class="mp-settings__keys">
        {SHORTCUTS.map(([key, action]) => (
          <div>
            <dt>{key}</dt>
            <dd>{action}</dd>
          </div>
        ))}
      </dl>,
      <h3 class="mp-settings__title">About</h3>,
      <p>
        mPlay3r {CORE_VERSION}
        <br />
        PolyForm Noncommercial License 1.0.0
      </p>,
      desktopInfo?.dataDir && <p>Data folder: {desktopInfo.dataDir}</p>,
    ];
  }

  private renderTheme() {
    const { player, pluginHost } = this;
    const active = pluginHost.getActiveTheme()?.key;
    return [
      <fieldset class="mp-settings__group">
        <legend class="mp-settings__title">Interface</legend>
        {this.renderChoice('theme', 'Default', !active, () => pluginHost.chooseTheme(null))}
        {pluginHost.getThemes().map(({ key, name }) => this.renderChoice('theme', name, key === active, () => pluginHost.chooseTheme(key)))}
      </fieldset>,
      // With `inherit`, the page chooses the colors.
      this.palette !== 'inherit' && (
        <fieldset class="mp-settings__group">
          <legend class="mp-settings__title">Colors</legend>
          {PALETTES.map(({ id, name, swatch, accent }) =>
            this.renderChoice(
              'palette',
              name,
              id === this.palette,
              () => void player.setPalette(id),
              `linear-gradient(135deg, ${swatch} 50%, ${accent} 50%)`,
            ),
          )}
        </fieldset>
      ),
    ];
  }

  private renderPlugins() {
    const plugins = this.pluginHost.getPlugins();
    if (plugins.length === 0) {
      return [
        <p>No plugin is installed.</p>,
        <ds-trigger mods="mp-pill" target={this.playerTarget} action={'toggleSettings:["store"]'}>
          Browse the Store
        </ds-trigger>,
      ];
    }
    return plugins.map(({ manifest: { id, name, version }, status, lastError }) => (
      <article class="mp-settings__card" key={id}>
        <header class="mp-settings__header">
          <h3 class="mp-settings__title">{name}</h3>
          <span>v{version}</span>
          <ds-toggle
            type="switch"
            checked={status === 'active'}
            label={`Enable ${name}`}
            onToggle={(event: Event) => void this.togglePlugin(id, event as CustomEvent)}
          />
        </header>
        {lastError && (
          <p class="mp-settings__error" tabindex="0">
            {lastError}
          </p>
        )}
        {this.slots
          .filter(slot => slot.pluginId === id)
          .map(slot => (
            <div
              class="mp-slot"
              key={slot.key}
              role="group"
              aria-label={slot.title ?? name}
              ref={el => this.mounts.bind(slot.key, el, root => this.mountSlot(slot, root))}
            />
          ))}
      </article>
    ));
  }

  /** Outside `render()`, where Stencil would give each element a key of 40 characters. */
  private renderWindow() {
    const { tab, playerTarget } = this;
    const id = `${playerTarget.slice(1)}-settings`;
    return (
      <dialog
        class="mp-settings"
        aria-labelledby={id}
        ref={el => (this.dialog = el)}
        onKeyDown={this.handleKey}
        onKeyUp={this.handleKey}
        onMouseDown={event => (this.pressedOutside = event.target === this.dialog)}
        onClick={event => {
          if (this.pressedOutside && event.target === this.dialog) {
            this.close();
          }
        }}
      >
        <div class="mp-settings__window">
          <header class="mp-settings__header">
            <h2 class="mp-settings__title" id={id}>
              Settings
            </h2>
            <ds-trigger mods="mp-icon" target={playerTarget} action="toggleSettings" label="Close settings">
              <ds-icon type="cancel" />
            </ds-trigger>
          </header>
          <div class="mp-settings__tabs" role="tablist" aria-labelledby={id} onKeyDown={event => void this.handleTabKey(event)}>
            {this.tabs.map(([name, label]) => (
              <button
                type="button"
                role="tab"
                id={`${id}-${name}`}
                aria-controls={`${id}-panel`}
                aria-selected={String(name === tab)}
                tabindex={name === tab ? '0' : '-1'}
                onClick={() => void this.showTab(name)}
              >
                {label}
              </button>
            ))}
          </div>
          <div class="mp-settings__panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} key={tab}>
            {tab === 'theme' ? (
              this.renderTheme()
            ) : tab === 'plugins' ? (
              this.renderPlugins()
            ) : tab === 'store' ? (
              <mp-store pluginHost={this.pluginHost} registries={this.registries} coreVersion={CORE_VERSION} />
            ) : (
              this.renderGeneral()
            )}
          </div>
        </div>
        {/* The one of the player is behind this window. */}
        <ds-toaster position="bottom,right" closingDelay={2600} maxDisplayedToast={2} />
      </dialog>
    );
  }

  render() {
    return <Host>{this.renderWindow()}</Host>;
  }
}
