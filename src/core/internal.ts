/**
 * Internal helpers shared by the core modules.
 * Not part of the public API: this file is deliberately NOT re-exported by `src/core/index.ts`.
 */

const ARTIST_TITLE_PATTERN = /^(.+?)\s+[-–—]\s+(.+)$/;

/**
 * Splits "Artist - Title" at the first dash (`-`, `–` or `—`) surrounded by whitespace.
 * Without such a separator, or when one side is empty after trimming, the whole text is the title and `artist` is absent.
 */
export function splitArtistTitle(text: string): { artist?: string; title: string } {
  const match = text.match(ARTIST_TITLE_PATTERN);
  const artist = match?.[1].trim();
  const title = match?.[2].trim();
  return artist && title ? { artist, title } : { title: text };
}

/**
 * Returns the fetch to call: the custom one when it is set and is not `globalThis.fetch`, the global one otherwise.
 * The comparison runs at call time, so a `fetch` replaced later is honoured.
 * The result is a plain function, safe to keep in a property: calling the browser's own `fetch` as a method of
 * another object (`this.fetcher(url)`) throws "Illegal invocation".
 */
export function safeFetcher(custom?: typeof fetch): typeof fetch {
  return (...args: Parameters<typeof fetch>) => (custom && custom !== globalThis.fetch ? custom(...args) : globalThis.fetch(...args));
}

/** Version of the core API, checked against package.json by scripts/check-release.mjs. */
export const CORE_VERSION = '0.3.1';
