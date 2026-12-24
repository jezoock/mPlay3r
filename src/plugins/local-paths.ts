import type { Track } from '../core/types';

/** Addresses of a file of this computer: chosen in the browser, or served to its own page by the desktop application. */
const LOCAL_SRC = /^(blob:|file:|mplay3r:|[a-z]:[\\/]|\\\\|https?:\/\/(mplay3r\.localhost|127\.0\.0\.1:\d+\/[\da-f]{64})\b)/i;

const copies = new WeakMap<Track, Track>();
const copiedLists = new WeakMap<Track[], Track[]>();

/** The same copy each time for a track, brought up to date: the player changes its tracks in place. */
function hidePath(track: Track): Track {
  if (!track.filePath && !LOCAL_SRC.test(track.src)) {
    return track;
  }
  const copy = copies.get(track) ?? ({} as Track);
  copies.set(track, copy);
  return Object.assign(copy, track, { src: '', filePath: undefined });
}

/** A list is read once: the player makes a new one when a track changes, but the updates of the playback share it. */
function hidePaths(tracks: Track[]): Track[] {
  let list = copiedLists.get(tracks);
  if (!list) {
    copiedLists.set(tracks, (list = tracks.map(hidePath)));
  }
  return list;
}

/** What a plugin without `track-metadata` receives in place of a state or of an event: not where the local files are. */
export function withoutLocalPaths<T extends object>(payload: T): T {
  const { track, currentTrack, tracks } = payload as { track?: Track | null; currentTrack?: Track | null; tracks?: Track[] };
  return track || currentTrack || tracks
    ? {
        ...payload,
        ...(tracks && { tracks: hidePaths(tracks) }),
        ...(track && { track: hidePath(track) }),
        ...(currentTrack && { currentTrack: hidePath(currentTrack) }),
      }
    : payload;
}
