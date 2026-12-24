import { Component, Element, h, Host, Prop } from '@stencil/core';
import type { MiniLabels, Track } from '../../core';
import { focusIfLost } from '../focus-if-lost';

/**
 * The player on one line (`mini`): the controls, the name of the track, and the button which shows the whole player.
 * The names of the buttons are native tooltips: in the corner or the bar of a page, one drawn inside would be cut.
 */
@Component({
  tag: 'mp-mini',
  styleUrl: 'mp-mini.scss',
})
export class MpMini {
  @Element() el!: HTMLElement;

  @Prop() playerTarget!: string;
  @Prop() labels!: MiniLabels;
  @Prop() playing = false;
  @Prop() track: Track | null = null;
  /** The whole player is shown under the line. */
  @Prop() expanded = false;
  /** Gives the focus to the last button, whose counterpart had it. */
  @Prop() takeFocus = false;

  componentDidLoad() {
    if (this.takeFocus) {
      focusIfLost(this.el.querySelector<HTMLElement>('.mp-mini__toggle'));
    }
  }

  private renderButton(action: string, icon: string, label: string, disabled = false, className?: string) {
    return (
      <ds-trigger
        class={className}
        mods="mp-icon"
        target={this.playerTarget}
        action={action}
        disabled={disabled}
        label={label}
        title={label}
      >
        <ds-icon type={icon} />
      </ds-trigger>
    );
  }

  render() {
    const { labels, playing, track, expanded } = this;
    return (
      <Host class="mp-mini">
        {this.renderButton('previous', 'skip-back', labels.previous, !track)}
        {this.renderButton('togglePlay', playing ? 'pause' : 'play', playing ? labels.pause : labels.play)}
        {this.renderButton('next', 'skip-forward', labels.next, !track)}
        {track ? (
          <span class="mp-mini__name" title={track.artist ? `${track.title} — ${track.artist}` : track.title}>
            {track.title}
            {track.artist && <span class="ds-visually-hidden"> — {track.artist}</span>}
          </span>
        ) : (
          <span class="mp-mini__name --empty" title={labels.noTrack}>
            {labels.noTrack}
          </span>
        )}
        {this.renderButton(
          'toggleMini',
          expanded ? 'arrow-up' : 'arrow-down',
          expanded ? labels.reduce : labels.expand,
          false,
          'mp-mini__toggle',
        )}
      </Host>
    );
  }
}
