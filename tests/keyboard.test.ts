import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runShortcut } from '../src/components/mplay3r-app/keyboard';
import type { ShortcutPlayer } from '../src/components/mplay3r-app/keyboard';

const METHODS = [
  'play',
  'togglePlay',
  'stop',
  'previous',
  'next',
  'toggleShuffle',
  'cycleRepeat',
  'toggleMute',
  'seekRelative',
  'adjustVolume',
];

/** An element described by the selector it matches, and those of its ancestors. */
class FakeElement {
  private self: string;
  private ancestors: string[];
  constructor(self: string, ...ancestors: string[]) {
    this.self = self;
    this.ancestors = ancestors;
  }
  matches(selector: string) {
    return selector.split(', ').includes(this.self);
  }
  closest(selector: string) {
    return [this.self, ...this.ancestors].includes(selector) ? this : null;
  }
}

function createPlayer(globalShortcuts = false) {
  const calls: string[] = [];
  const children = new Set<unknown>();
  const methods = METHODS.map(name => [name, async (...args: unknown[]) => void calls.push([name, ...args].join(' '))]);
  const player = { host: { contains: (element: unknown) => children.has(element) }, globalShortcuts, ...Object.fromEntries(methods) };
  const child = (self: string, ...ancestors: string[]) => {
    const element = new FakeElement(self, ...ancestors, 'mplay3r-app');
    children.add(element);
    return element;
  };
  return { player: player as ShortcutPlayer, calls, child };
}

interface PressOptions extends Partial<KeyboardEvent> {
  owner?: ShortcutPlayer;
}

/** Presses a key and tells whether it was taken. By default, this player is the one in use. */
function press(key: string, target: FakeElement | null, player: ShortcutPlayer, options: PressOptions = {}) {
  const { owner, ...init } = { owner: player, ...options };
  const event = { key, target, defaultPrevented: false, preventDefault: () => (event.defaultPrevented = true), ...init };
  runShortcut(event as unknown as KeyboardEvent, player, owner);
  return event.defaultPrevented;
}

const body = new FakeElement('body');

describe('keyboard shortcuts', () => {
  it('runs one action per key, whatever its case, and takes the key', () => {
    const { player, calls, child } = createPlayer();
    const keys = [' ', 'z', 'x', 'c', 'v', 'b', 's', 'r', 'm', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Z'];
    assert.ok(keys.every(key => press(key, child('div'), player)));
    assert.deepEqual(calls, [
      'togglePlay',
      'previous',
      'play',
      'togglePlay',
      'stop',
      'next',
      'toggleShuffle',
      'cycleRepeat',
      'toggleMute',
      'seekRelative -5',
      'seekRelative 5',
      'adjustVolume 0.05',
      'adjustVolume -0.05',
      'previous',
    ]);
  });

  it('leaves the other keys to the page', () => {
    const { player, calls, child } = createPlayer();
    for (const key of ['a', 'Enter', 'constructor', '__proto__', '']) {
      assert.equal(press(key, child('div'), player), false, key);
    }
    assert.deepEqual(calls, []);
  });

  it('ignores a key already used, or pressed with a modifier', () => {
    const { player, calls, child } = createPlayer();
    for (const init of [{ defaultPrevented: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      press('m', child('div'), player, init);
    }
    assert.deepEqual(calls, []);
    press('m', child('div'), player, { shiftKey: true });
    assert.deepEqual(calls, ['toggleMute']);
  });

  it('ignores the keys typed in a field or a list of choices', () => {
    const { player, calls, child } = createPlayer(true);
    const fields = ['input', 'textarea', 'select', '[contenteditable="true"]'].map(self => child(self));
    for (const target of [...fields, child('button', 'ds-select'), new FakeElement('input')]) {
      assert.equal(press('m', target, player), false);
    }
    assert.deepEqual(calls, []);
  });

  it('leaves the space bar, and it alone, to the focused control', () => {
    const { player, calls, child } = createPlayer();
    for (const self of ['button', '[role="button"]', '[role="switch"]', '[role="listitem"]']) {
      assert.equal(press(' ', child(self), player), false);
      assert.equal(press('m', child(self), player), true);
    }
    assert.deepEqual(calls, Array(4).fill('toggleMute'));
  });

  it('needs global shortcuts outside the player, and never acts for another one', () => {
    const local = createPlayer();
    assert.equal(press('m', body, local.player), false);
    const global = createPlayer(true);
    assert.equal(press('m', local.child('div'), global.player), false);
    assert.equal(press('m', body, global.player), true);
    assert.equal(press('m', null, local.player), true, 'a key without a target is for every player');
    assert.deepEqual([local.calls, global.calls], [['toggleMute'], ['toggleMute']]);
  });

  it('lets the player in use go first among those with global shortcuts', () => {
    const player = createPlayer(true).player;
    const pressFor = (owner: ShortcutPlayer | undefined) => press('m', body, player, { owner });
    assert.equal(pressFor(createPlayer(true).player), false);
    assert.equal(pressFor(createPlayer(false).player), true);
    assert.equal(pressFor(undefined), true);
    assert.equal(pressFor(player), true);
  });

  it('acts in the player which holds the focus, whoever is in use', () => {
    const { player, child } = createPlayer();
    assert.equal(press('m', child('div'), player, { owner: createPlayer(true).player }), true);
  });
});
