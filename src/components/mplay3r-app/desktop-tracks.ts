/** The files behind the tracks of the desktop application: imported playlists, and the playlist saved at the last run. */
import type { DesktopAudioFile, PlatformBridge, Track, TrackInput } from '../../core';

/** Playlist entries that are addresses, not file paths. */
const URL_ENTRY = /^((https?|blob|data|file|mplay3r):|[a-z][a-z0-9+.-]+:\/\/)/i;

/**
 * Authorizes native paths and tells which file each one leads to; missing files have no entry, empty paths are left out.
 * The answers carry canonical paths and leave missing files out: only an identical path, or a path asked
 * alone, pairs an answer with its request.
 */
export async function resolveNativePaths(
  bridge: PlatformBridge,
  requested: Array<string | undefined>,
): Promise<Map<string, DesktopAudioFile>> {
  const paths = requested.filter((path): path is string => Boolean(path));
  const found = new Map<string, DesktopAudioFile>();
  const answers = (await bridge.resolveAudioPaths(paths)) ?? [];
  const byPath = new Map(answers.map(file => [file.path, file]));
  const others = new Set<string>();
  let paired = 0;
  for (const path of paths) {
    const file = byPath.get(path);
    if (file) {
      found.set(path, file);
      paired += 1;
    } else {
      others.add(path);
    }
  }
  // Without an answer left over, the other paths lead nowhere.
  const queue = answers.length > paired ? Array.from(others) : [];
  for (let start = 0; start < queue.length; start += 16) {
    await Promise.all(
      queue.slice(start, start + 16).map(async path => {
        const [file] = (await bridge.resolveAudioPaths([path])) ?? [];
        if (file) {
          found.set(path, file);
        }
      }),
    );
  }
  return found;
}

/** A playlist location as a native path; a relative one starts from `dir`, the folder of the playlist. */
export function toNativePath(entry: string, dir: string): string {
  // Drive or share of a Windows folder.
  const root = /^([a-z]:|\\\\[^\\]+\\[^\\]+)/i.exec(dir)?.[0];
  // Already absolute on POSIX, or written for Windows and read elsewhere: kept as it is.
  if (!root && /^(\/|\\\\|[a-z]:)/i.test(entry)) {
    return entry;
  }
  const separator = root ? '\\' : '/';
  const path = entry.replace(root ? /\//g : /\\/g, separator).replace(/^(\.[\\/]+)+/, '');
  if (root ? /^([a-z]:|\\\\)/i.test(path) : path.startsWith('/')) {
    return path;
  }
  if (path.startsWith('\\')) {
    return root + path;
  }
  return /[\\/]$/.test(dir) ? dir + path : dir + separator + path;
}

/**
 * The path in a `file://` address: `file:///music/a%20b.mp3`, `file:///C:/a.mp3` or `file://nas/music/a.mp3`.
 * Another form, or a name which is not UTF-8, has none.
 */
export function fileUrlPath(url: string): string | undefined {
  const [, host, encoded] = /^file:\/\/([^/]*)(\/.*)$/is.exec(url) ?? [];
  if (!encoded) {
    return undefined;
  }
  let path: string;
  try {
    // Many programs write the address without encoding it: a `%` alone is part of the name.
    path = decodeURIComponent(encoded.replace(/%(?![\da-f]{2})/gi, '%25'));
  } catch {
    return undefined;
  }
  const isLocal = /^(localhost)?$/i.test(host);
  if (isLocal && !/^\/[a-z]:/i.test(path)) {
    return path;
  }
  return (isLocal ? path.slice(1) : `\\\\${host}${path}`).replace(/\//g, '\\');
}

/**
 * Makes the files of an imported desktop playlist playable, keeping the order, titles and durations.
 * `missing` counts the files that were not found: their entries stay, with the path they point to.
 */
export async function locatePlaylistTracks(bridge: PlatformBridge, entries: TrackInput[], dir: string) {
  const paths = entries.map(entry => {
    if (entry.filePath) {
      return dir ? toNativePath(entry.filePath, dir) : entry.filePath;
    }
    if (/^file:/i.test(entry.src)) {
      return fileUrlPath(entry.src);
    }
    return dir && !URL_ENTRY.test(entry.src) ? toNativePath(entry.src, dir) : undefined;
  });
  const files = await resolveNativePaths(bridge, paths);
  const tracks = entries.map((entry, index) => {
    const path = paths[index];
    return path ? { ...entry, ...locate(path, files.get(path)) } : entry;
  });
  return { tracks, missing: countMissing(tracks) };
}

/** Where a track is for this run. Without its file, it keeps the path which will find it again. */
const locate = (path: string, file?: DesktopAudioFile) =>
  file ? { src: file.url, filePath: file.path } : { src: path, filePath: path, missing: true };

const countMissing = (tracks: TrackInput[]) => tracks.filter(track => track.missing).length;

/** Gives the saved tracks the address of their files for this run. Those whose file was not found are marked. */
export async function relinkSavedTracks(bridge: PlatformBridge, savedTracks: TrackInput[]) {
  const files = await resolveNativePaths(
    bridge,
    savedTracks.map(track => track.filePath),
  );
  const tracks = savedTracks.map(track => (track.filePath ? { ...track, ...locate(track.filePath, files.get(track.filePath)) } : track));
  return { tracks, missing: countMissing(tracks) };
}

/** Looks again for the files of the tracks marked as missing. The tracks found are changed in place. */
export async function findMissingTracks(bridge: PlatformBridge, tracks: Track[]): Promise<void> {
  const missing = tracks.filter(track => track.missing);
  const files = await resolveNativePaths(
    bridge,
    missing.map(track => track.filePath),
  );
  for (const track of missing) {
    const file = files.get(track.filePath ?? '');
    if (file) {
      Object.assign(track, { src: file.url, filePath: file.path, missing: undefined });
    }
  }
}
