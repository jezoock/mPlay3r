/** Sharing of `navigator.mediaSession`, which the page has only once, between its players. */
import type { PlaybackStatus, Track } from '../../core';
import type { ShortcutPlayer } from './keyboard';

export interface MediaSessionPlayer extends ShortcutPlayer {
  status: PlaybackStatus;
  playlist: { getCurrentTrack(): Track | null };
  pause(): Promise<void>;
}

/** The players of the page. The last one owns MediaSession. */
const players: MediaSessionPlayer[] = [];

const ACTIONS: Array<[MediaSessionAction, (player: MediaSessionPlayer) => Promise<void>]> = [
  ['play', player => player.play()],
  ['pause', player => player.pause()],
  ['stop', player => player.stop()],
  ['previoustrack', player => player.previous()],
  ['nexttrack', player => player.next()],
  ['seekbackward', player => player.seekRelative(-10)],
  ['seekforward', player => player.seekRelative(10)],
];

export function getMediaSessionOwner(): MediaSessionPlayer | undefined {
  return players[players.length - 1];
}

/** Takes a place behind the owner of MediaSession while it is in use; else the last player loaded owns it. */
export function joinMediaSession(player: MediaSessionPlayer): void {
  if (players.includes(player)) {
    return;
  }
  const owner = getMediaSessionOwner();
  if (owner?.status === 'playing' || owner?.status === 'paused') {
    players.unshift(player);
  } else {
    claimMediaSession(player);
  }
}

/** Makes this player the owner of MediaSession, which then shows it. */
export function claimMediaSession(player: MediaSessionPlayer): void {
  const previous = getMediaSessionOwner();
  if (players.includes(player)) {
    players.splice(players.indexOf(player), 1);
  }
  players.push(player);
  setHandlers(player, true);
  if (player.status !== 'stopped') {
    updateMediaSessionMetadata(player, player.playlist.getCurrentTrack());
  } else if (previous && previous !== player) {
    updateMediaSessionMetadata(player, null);
  }
  updateMediaSessionState(player);
}

/** Leaves the players of the page; the owner of MediaSession clears it and hands it over. */
export function releaseMediaSession(player: MediaSessionPlayer): void {
  const index = players.indexOf(player);
  if (index < 0) {
    return;
  }
  if (index < players.length - 1) {
    players.splice(index, 1);
    return;
  }
  setHandlers(player, false);
  player.status = 'stopped';
  updateMediaSessionMetadata(player, null);
  updateMediaSessionState(player);
  players.pop();
  const next = getMediaSessionOwner();
  if (next) {
    claimMediaSession(next);
  }
}

/** Shows this track, if the player owns MediaSession. */
export function updateMediaSessionMetadata(player: MediaSessionPlayer, track: Track | null): void {
  if (!ownsMediaSession(player) || typeof MediaMetadata === 'undefined') {
    return;
  }
  try {
    navigator.mediaSession.metadata = track
      ? new MediaMetadata({
          title: track.title,
          artist: track.artist || 'mPlay3r',
          album: track.album || '',
        })
      : null;
  } catch {
    // Ignore MediaMetadata failures.
  }
}

/** Shows the status of this player, if it owns MediaSession. */
export function updateMediaSessionState(player: MediaSessionPlayer): void {
  if (!ownsMediaSession(player)) {
    return;
  }
  try {
    navigator.mediaSession.playbackState = player.status === 'playing' || player.status === 'paused' ? player.status : 'none';
  } catch {
    // Ignore playbackState errors.
  }
}

function ownsMediaSession(player: MediaSessionPlayer): boolean {
  return getMediaSessionOwner() === player && typeof navigator !== 'undefined' && 'mediaSession' in navigator;
}

function setHandlers(player: MediaSessionPlayer, active: boolean): void {
  if (!ownsMediaSession(player)) {
    return;
  }
  for (const [action, run] of ACTIONS) {
    try {
      navigator.mediaSession.setActionHandler(action, active ? () => void run(player) : null);
    } catch {
      // Some WebViews do not support every MediaSession action.
    }
  }
}
