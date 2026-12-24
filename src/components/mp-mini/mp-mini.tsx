import { Component, Element, h, Host, Prop, State, Watch } from '@stencil/core';
import type { MiniLabels, PaletteId, PlayerSnapshot } from '../../core';

const LABELS: MiniLabels = {
  player: 'Music',
  previous: 'Previous track',
  play: 'Play',
  pause: 'Pause',
  next: 'Next track',
  noTrack: 'No track',
};

/**
 * One line which controls a player elsewhere in the page: `<mp-mini target="#my-player">`. The sound, the playlist and the
 * colors are those of the player, which may come later, be replaced or be hidden.
 *
 * Native buttons and not `ds-trigger`, which looks for its target only once. Their names are native tooltips: one drawn in
 * the page would be cut by the bar the line is in.
 */
@Component({
  tag: 'mp-mini',
  styleUrl: 'mp-mini.scss',
})
export class MpMini {
  @Element() el!: HTMLElement;

  /** Selector of the player, as the `target` of a `ds-trigger`. */
  @Prop() target!: string;
  /** Texts, in the language of the page. Those left out are in English. */
  @Prop() labels?: Partial<MiniLabels>;

  @State() private player: HTMLMplay3rAppElement | null = null;
  @State() private state?: PlayerSnapshot;
  @State() private palette: PaletteId = 'inherit';

  private observer?: MutationObserver;

  connectedCallback() {
    this.observer = new MutationObserver(() => this.findPlayer());
    this.observer.observe(document, { childList: true, subtree: true });
    this.findPlayer();
  }

  disconnectedCallback() {
    this.observer?.disconnect();
    this.follow(null);
  }

  @Watch('target')
  findPlayer() {
    const player = this.target ? document.querySelector<HTMLMplay3rAppElement>(this.target) : null;
    if (player !== this.player) {
      this.follow(player);
    }
  }

  private follow(player: HTMLMplay3rAppElement | null) {
    this.player?.removeEventListener('mpStateChange', this.handleState);
    this.player?.removeEventListener('mpPaletteChange', this.handlePalette);
    this.player = player;
    this.state = undefined;
    if (player) {
      player.addEventListener('mpStateChange', this.handleState);
      player.addEventListener('mpPaletteChange', this.handlePalette);
      void this.readState(player);
    }
  }

  private async readState(player: HTMLMplay3rAppElement) {
    await customElements.whenDefined('mplay3r-app');
    await player.componentOnReady?.();
    const state = await player.getState();
    // An event may have brought a newer one.
    if (player === this.player && !this.state) {
      this.setState(state);
    }
  }

  private setState(state: PlayerSnapshot) {
    this.state = state;
    this.palette = state.palette;
  }

  private handleState = (event: CustomEvent<PlayerSnapshot>) => this.setState(event.detail);

  private handlePalette = (event: CustomEvent<{ palette: PaletteId }>) => {
    this.palette = event.detail.palette;
  };

  private renderButton(icon: string, label: string, disabled: boolean, action: 'previous' | 'togglePlay' | 'next') {
    return (
      <button
        type="button"
        class="mp-mini__button"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => void this.player?.[action]()}
      >
        <ds-icon type={icon} />
      </button>
    );
  }

  render() {
    const labels = { ...LABELS, ...this.labels };
    const track = this.state?.currentTrack;
    const playing = this.state?.status === 'playing';
    const name = track ? [track.title, track.artist].filter(Boolean).join(' — ') : labels.noTrack;
    const inherit = this.palette === 'inherit';
    return (
      <Host
        class={{ 'mp-mini': true, '--inherit': inherit }}
        data-mp-palette={inherit ? undefined : this.palette}
        role="group"
        aria-label={labels.player}
      >
        {this.renderButton('skip-back', labels.previous, !track, 'previous')}
        {this.renderButton(playing ? 'pause' : 'play', playing ? labels.pause : labels.play, !this.player, 'togglePlay')}
        {this.renderButton('skip-forward', labels.next, !track, 'next')}
        <span class={{ 'mp-mini__name': true, '--empty': !track }} title={name}>
          {track ? track.title : name}
          {track?.artist && <span class="ds-visually-hidden"> — {track.artist}</span>}
        </span>
      </Host>
    );
  }
}
