import { Component, Element, h, Host, Prop } from '@stencil/core';
import { focusIfLost } from '../focus-if-lost';

/**
 * Minimalist header bar for mPlay3r.
 * Every control uses `<ds-trigger>` targeting the host `<mplay3r-app>` element.
 */
@Component({
  tag: 'mp-header',
  styleUrl: 'mp-header.scss',
})
export class MpHeader {
  @Element() el!: HTMLElement;

  @Prop() playerTarget!: string;
  @Prop() showEqualizer = false;
  @Prop() showPlaylist = true;
  @Prop() showSettings = false;
  @Prop() hasPluginPanels = false;
  @Prop() showPluginPanel = false;
  @Prop() compact = false;
  /** Name of the button which reduces the player to one line, in the place of the compact one. */
  @Prop() miniLabel = '';
  /** Gives the focus to this button, whose counterpart had it. */
  @Prop() takeFocus = false;
  @Prop() isPortable = false;
  @Prop() isDesktop = false;
  @Prop() alwaysOnTop = false;

  componentDidLoad() {
    if (this.takeFocus && this.miniLabel) {
      focusIfLost(this.el.querySelector<HTMLElement>('.mp-mini__toggle'));
    }
  }

  render() {
    return (
      <Host class="mp-header" data-tauri-drag-region={this.isDesktop ? '' : undefined}>
        <div class="mp-header__brand" data-tauri-drag-region={this.isDesktop ? '' : undefined}>
          <ds-icon class="mp-header__logo" type="music" />
          <span class="mp-header__title" data-tauri-drag-region={this.isDesktop ? '' : undefined}>
            mPlay3r
          </span>
          {this.isPortable && (
            <ds-badge class="mp-header__portable" type="info">
              Portable
            </ds-badge>
          )}
        </div>

        <div class="mp-header__toggles" role="group" aria-label="Panels">
          <ds-trigger
            mods={this.showEqualizer && !this.compact ? 'mp-pill,active' : 'mp-pill'}
            target={this.playerTarget}
            action="toggleEqualizer"
            label="Toggle equalizer"
            aria-pressed={this.showEqualizer && !this.compact ? 'true' : 'false'}
          >
            <ds-icon type="sliders" />
            <span>EQ</span>
          </ds-trigger>

          <ds-trigger
            mods={this.showPlaylist && !this.compact ? 'mp-pill,active' : 'mp-pill'}
            target={this.playerTarget}
            action="togglePlaylist"
            label="Toggle playlist"
            aria-pressed={this.showPlaylist && !this.compact ? 'true' : 'false'}
          >
            <ds-icon type="playlist" />
            <span>PL</span>
          </ds-trigger>

          {this.hasPluginPanels && (
            <ds-trigger
              mods={this.showPluginPanel && !this.compact ? 'mp-pill,active' : 'mp-pill'}
              target={this.playerTarget}
              action="togglePluginPanel"
              label="Toggle plugin panel"
              aria-pressed={this.showPluginPanel && !this.compact ? 'true' : 'false'}
            >
              <span>EXT</span>
            </ds-trigger>
          )}

          <ds-trigger
            class="mp-header__settings"
            mods={this.showSettings ? 'mp-pill,active' : 'mp-pill'}
            target={this.playerTarget}
            action="toggleSettings"
            label="Settings"
            aria-haspopup="dialog"
          >
            <ds-icon type="cog" />
            <span>Settings</span>
          </ds-trigger>

          {this.miniLabel ? (
            <ds-trigger
              class="mp-mini__toggle"
              mods="mp-icon"
              target={this.playerTarget}
              action="toggleMini"
              label={this.miniLabel}
              title={this.miniLabel}
            >
              <ds-icon type="arrow-up" />
            </ds-trigger>
          ) : (
            <ds-trigger
              mods={this.compact ? 'mp-icon,active' : 'mp-icon'}
              target={this.playerTarget}
              action="toggleCompact"
              label={this.compact ? 'Expand player' : 'Compact mode'}
              aria-pressed={this.compact ? 'true' : 'false'}
            >
              <ds-icon type={this.compact ? 'arrow-down' : 'arrow-up'} />
            </ds-trigger>
          )}

          {this.isDesktop && (
            <div class="mp-header__win-controls" role="group" aria-label="Window controls">
              <ds-trigger
                mods={this.alwaysOnTop ? 'mp-win,active' : 'mp-win'}
                target={this.playerTarget}
                action="toggleAlwaysOnTop"
                label={this.alwaysOnTop ? 'Unpin window' : 'Always on top'}
                aria-pressed={this.alwaysOnTop ? 'true' : 'false'}
              >
                <span aria-hidden="true">⊤</span>
              </ds-trigger>
              <ds-trigger mods="mp-win" target={this.playerTarget} action="minimizeWindow" label="Minimize window">
                <span aria-hidden="true">—</span>
              </ds-trigger>
              <ds-trigger mods="mp-win,close" target={this.playerTarget} action="closeWindow" label="Close mPlay3r">
                <span aria-hidden="true">×</span>
              </ds-trigger>
            </div>
          )}
        </div>
      </Host>
    );
  }
}
