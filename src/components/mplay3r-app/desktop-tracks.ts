/** The files behind the tracks of the desktop application: imported playlists, and the playlist saved at the last run. */
import type { DesktopAudioFile, PlatformBridge, TrackInput } from '../../core';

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
  let missing = 0;
  const tracks = entries.map((entry, index) => {
    const path = paths[index];
    if (!path) {
      return entry;
    }
    const file = files.get(path);
    if (!file) {
      missing += 1;
    }
    return { ...entry, src: file?.url ?? path, filePath: file?.path ?? path };
  });
  return { tracks, missing };
}

/** Gives the saved tracks the address of their files for this run. Those whose file was not found are dropped. */
export function relinkSavedTracks(savedTracks: TrackInput[], files: Map<string, DesktopAudioFile>) {
  const tracks = savedTracks.flatMap(track => {
    if (!track.filePath) {
      return [track];
    }
    const file = files.get(track.filePath);
    return file ? [{ ...track, src: file.url, filePath: file.path }] : [];
  });
  return { tracks, missing: savedTracks.length - tracks.length };
}
