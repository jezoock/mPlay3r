import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { followContentSize } from '../src/components/mplay3r-app/window-autosize';
import type { PlatformBridge } from '../src/core';

const globals = globalThis as Record<string, unknown>;

describe('size of the desktop window', () => {
  let frames: Map<number, () => void>;
  let observers: Array<{ notify: () => void; observed: unknown[]; connected: boolean }>;
  let sizes: string[];
  let rect: { width: number; height: number };
  const host = { getBoundingClientRect: () => rect } as unknown as HTMLElement;
  const bridge = {
    resizeWindowToContent: async (width: number, height: number) => void sizes.push(`${width}x${height}`),
  } as PlatformBridge;

  const nextFrame = () => {
    const due = Array.from(frames.values());
    frames.clear();
    due.forEach(run => run());
  };

  beforeEach(() => {
    frames = new Map();
    observers = [];
    sizes = [];
    rect = { width: 300.2, height: 200 };
    let lastFrame = 0;
    globals.requestAnimationFrame = (run: () => void) => (frames.set(++lastFrame, run), lastFrame);
    globals.cancelAnimationFrame = (id: number) => frames.delete(id);
    globals.ResizeObserver = class {
      private entry: (typeof observers)[number];
      constructor(notify: () => void) {
        this.entry = { notify, observed: [], connected: true };
        observers.push(this.entry);
      }
      observe(element: unknown) {
        this.entry.observed.push(element);
      }
      disconnect() {
        this.entry.connected = false;
      }
    };
  });

  afterEach(() => {
    delete globals.requestAnimationFrame;
    delete globals.cancelAnimationFrame;
    delete globals.ResizeObserver;
  });

  it('sizes the window at once, then after a change, rounded up', () => {
    followContentSize(host, bridge);
    assert.deepEqual(observers[0].observed, [host]);
    nextFrame();
    rect = { width: 300, height: 410.5 };
    observers[0].notify();
    nextFrame();
    assert.deepEqual(sizes, ['301x200', '300x411']);
  });

  it('asks once for several changes in a frame, and not for the same or an empty size', () => {
    followContentSize(host, bridge);
    observers[0].notify();
    observers[0].notify();
    assert.equal(frames.size, 1);
    nextFrame();
    observers[0].notify();
    nextFrame();
    rect = { width: 0, height: 0 };
    observers[0].notify();
    nextFrame();
    assert.deepEqual(sizes, ['301x200']);
  });

  it('stops with the player, the pending frame included, and starts afresh for one which comes back', () => {
    const stop = followContentSize(host, bridge);
    nextFrame();
    observers[0].notify();
    rect = { width: 500, height: 500 };
    stop?.();
    nextFrame();
    assert.deepEqual([sizes, observers[0].connected], [['301x200'], false]);

    rect = { width: 300.2, height: 200 };
    followContentSize(host, bridge);
    nextFrame();
    assert.deepEqual(sizes, ['301x200', '301x200']);
  });

  it('does nothing in a page which cannot follow sizes', () => {
    delete globals.ResizeObserver;
    assert.equal(followContentSize(host, bridge), undefined);
    assert.equal(frames.size, 0);
  });
});
