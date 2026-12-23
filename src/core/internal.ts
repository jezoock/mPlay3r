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
