import type { PlatformBridge } from '../../core';

/**
 * Gives the native window the size of `host`, now and after each change, once per frame at most.
 * Returns the function which stops it, or `undefined` when the page cannot follow sizes.
 */
export function followContentSize(host: HTMLElement, bridge: PlatformBridge): (() => void) | undefined {
  if (typeof ResizeObserver === 'undefined') {
    return undefined;
  }
  let frame: number | undefined;
  let lastSize = '';
  const cancel = () => {
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
    }
  };
  const syncSize = () => {
    cancel();
    frame = requestAnimationFrame(() => {
      const rect = host.getBoundingClientRect();
      const width = Math.ceil(rect.width);
      const height = Math.ceil(rect.height);
      const size = `${width}x${height}`;
      if (width > 0 && height > 0 && size !== lastSize) {
        lastSize = size;
        void bridge.resizeWindowToContent?.(width, height);
      }
    });
  };
  const observer = new ResizeObserver(syncSize);
  observer.observe(host);
  syncSize();
  return () => {
    cancel();
    observer.disconnect();
  };
}
