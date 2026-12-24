import { savePersistedState } from '../../core';
import type { PlayerSnapshot, StorageAdapter } from '../../core';

/** Delay that groups settings changes into one write. */
const PERSIST_DELAY_MS = 200;

/**
 * Decides when the state of a player is written, and what is kept of it. Nothing is asked while `isActive` is false.
 * Without `getStorage`, it goes to the storage of the page.
 */
export function createPersistence(isActive: () => boolean, getState: () => PlayerSnapshot, getStorage?: () => StorageAdapter | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held = false;
  let requested = false;

  /** Writes the state now if a write is pending. The adapter is called before this function returns. */
  const flush = (): Promise<void> => {
    if (timer === undefined) {
      return Promise.resolve();
    }
    clearTimeout(timer);
    timer = undefined;
    const {
      volume,
      muted,
      balance,
      playbackRate,
      shuffle,
      repeat,
      showRemaining,
      palette,
      showEqualizer,
      showPlaylist,
      compact,
      equalizer,
      tracks,
    } = getState();
    const savedTracks = tracks
      // The address of a file chosen in the browser is lost with the page.
      .filter(track => !track.isObjectUrl)
      .map(({ id, src, title, artist, album, duration, format, filePath }) => ({
        id,
        src,
        title,
        artist,
        album,
        duration,
        format,
        filePath,
      }));
    const state = {
      volume,
      muted,
      balance,
      playbackRate,
      shuffle,
      repeat,
      showRemaining,
      palette,
      showEqualizer,
      showPlaylist,
      compact,
      equalizer,
      savedTracks,
    };
    return savePersistedState(state, getStorage?.());
  };

  /** Asks for a write, together with the changes to come. */
  const schedule = (): void => {
    if (!isActive()) {
      return;
    }
    if (held) {
      requested = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), PERSIST_DELAY_MS);
  };

  return {
    schedule,
    flush,
    /** Puts off the writes asked from now on, so that what is being restored is not overwritten. */
    hold(): void {
      held = true;
      requested = false;
    },
    /** Ends `hold`, and asks for the write that was put off. */
    resume(): void {
      held = false;
      if (requested) {
        schedule();
      }
    },
  };
}
