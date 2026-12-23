/**
 * Internal helpers shared by the core modules.
 * Not part of the public API: this file is deliberately NOT re-exported by `src/core/index.ts`.
 */

const ARTIST_TITLE_PATTERN = /^(.+?)\s+[-–—]\s+(.+)$/;

/**
 * Splits "Artist - Title" at the first dash (`-`, `–` or `—`) surrounded by whitespace.
 * Returns null when there is no such separator, or when one side is empty after trimming.
 */
export function splitArtistTitle(text: string): { artist: string; title: string } | null {
  const match = text.match(ARTIST_TITLE_PATTERN);
  if (!match) {
    return null;
  }
  const artist = match[1].trim();
  const title = match[2].trim();
  return artist && title ? { artist, title } : null;
}

/**
 * Returns the fetch to call: the custom one when it is set and is not `globalThis.fetch`, the global one otherwise.
 * The comparison runs at call time, so a `fetch` replaced later is honoured.
 * The global fetch is always called as `globalThis.fetch(...)`, never through a detached reference:
 * in browsers a detached `fetch` throws "Illegal invocation".
 */
export function safeFetcher(custom?: typeof fetch): typeof fetch {
  return (...args: Parameters<typeof fetch>) => (custom && custom !== globalThis.fetch ? custom(...args) : globalThis.fetch(...args));
}

/** Version of the core API, checked against package.json by scripts/check-release.mjs. */
export const CORE_VERSION = '0.1.0';
