import type { PluginDisposer } from '../../plugins/types';

interface Mount {
  el: HTMLElement;
  cleanup?: PluginDisposer;
}

export type PluginMounts = ReturnType<typeof createPluginMounts>;

/** The elements given to the plugins of a player, by key. A plugin which fails stops neither the others nor the render. */
export function createPluginMounts() {
  const mounts = new Map<string, Mount>();

  const cleanUp = (mount: Mount | undefined) => {
    try {
      mount?.cleanup?.();
    } catch {
      // Isolate plugin cleanup failures.
    }
  };

  return {
    /**
     * Follows the element rendered for `key`, as given by its `ref`: mounts the plugin in a new one, cleans up when it is
     * gone. `mount` may be asynchronous: a cleanup function which arrives too late is called at once.
     */
    bind(key: string, el: HTMLElement | null | undefined, mount: (el: HTMLElement) => unknown): void {
      const existing = mounts.get(key);
      if (existing && existing.el === el) {
        return;
      }
      cleanUp(existing);
      if (!el) {
        mounts.delete(key);
        return;
      }
      const record: Mount = { el };
      mounts.set(key, record);
      try {
        void Promise.resolve(mount(el))
          .then(cleanup => {
            if (typeof cleanup === 'function') {
              if (mounts.get(key) === record) {
                record.cleanup = cleanup as PluginDisposer;
              } else {
                cleanup();
              }
            }
          })
          .catch(() => {
            // Isolate asynchronous mount failures.
          });
      } catch {
        // Isolate synchronous mount failures.
      }
    },

    /** Cleans up what is mounted under any other key, before the render removes its element. */
    keep(keys: string[]): void {
      for (const [key, mount] of Array.from(mounts)) {
        if (!keys.includes(key)) {
          cleanUp(mount);
          mounts.delete(key);
        }
      }
    },

    /** Cleans up everything: the player is released. */
    clear(): void {
      mounts.forEach(cleanUp);
      mounts.clear();
    },
  };
}
