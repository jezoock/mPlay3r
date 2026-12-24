import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { createPluginMounts } from '../src/components/mplay3r-app/plugin-mounts';

const element = () => ({}) as HTMLElement;
const settle = () => new Promise(done => setTimeout(done));

describe('elements given to the plugins', () => {
  let log: string[];
  let mounts: ReturnType<typeof createPluginMounts>;
  /** A plugin which writes what happens to it. */
  const plugin = (name: string) => () => {
    log.push(`mount ${name}`);
    return () => void log.push(`clean ${name}`);
  };

  beforeEach(() => {
    log = [];
    mounts = createPluginMounts();
  });

  it('mounts once per element, whatever the number of renders', async () => {
    const el = element();
    const given: unknown[] = [];
    mounts.bind('a', el, root => given.push(root));
    mounts.bind('a', el, root => given.push(root));
    assert.deepEqual(given, [el]);
    await settle();
    mounts.bind('a', el, root => given.push(root));
    assert.equal(given.length, 1);
  });

  it('cleans up when the element goes, or before mounting in another one', async () => {
    mounts.bind('a', element(), plugin('1'));
    await settle();
    mounts.bind('a', element(), plugin('2'));
    await settle();
    mounts.bind('a', null, plugin('never'));
    mounts.bind('a', undefined, plugin('never'));
    assert.deepEqual(log, ['mount 1', 'clean 1', 'mount 2', 'clean 2']);
    mounts.bind('a', element(), plugin('3'));
    assert.equal(log.at(-1), 'mount 3');
  });

  it('cleans up at once a mount which ends after its element is gone', async () => {
    const endings: Array<() => void> = [];
    const slow = (name: string) => () => new Promise(done => endings.push(() => done(() => log.push(`clean ${name}`))));
    mounts.bind('gone', element(), slow('gone'));
    mounts.bind('gone', null, slow('gone'));
    mounts.bind('replaced', element(), slow('replaced'));
    mounts.bind('replaced', element(), slow('kept'));
    mounts.bind('dropped', element(), slow('dropped'));
    mounts.keep(['replaced']);
    assert.deepEqual(log, []);

    endings.forEach(end => end());
    await settle();
    assert.deepEqual(log, ['clean gone', 'clean replaced', 'clean dropped']);

    mounts.clear();
    assert.equal(log.at(-1), 'clean kept');
  });

  it('does not wait for the cleanup function when the player is released meanwhile', async () => {
    mounts.bind('a', element(), async () => plugin('a')());
    mounts.clear();
    assert.deepEqual(log, ['mount a']);
    await settle();
    assert.deepEqual(log, ['mount a', 'clean a']);
  });

  it('keeps the given keys, and cleans up the others in the order they were mounted', async () => {
    for (const key of ['a', 'b', 'c']) {
      mounts.bind(key, element(), plugin(key));
    }
    await settle();
    log.length = 0;
    mounts.keep(['b', 'unknown']);
    assert.deepEqual(log, ['clean a', 'clean c']);
    // The render which follows removes the elements: nothing is cleaned up twice.
    mounts.bind('a', null, plugin('a'));
    mounts.keep([]);
    mounts.clear();
    assert.deepEqual(log, ['clean a', 'clean c', 'clean b']);
  });

  it('isolates the plugins which fail', async () => {
    const fail = (message: string) => () => {
      log.push(message);
      throw new Error(message);
    };
    mounts.bind('throws', element(), fail('throws'));
    mounts.bind('rejects', element(), async () => fail('rejects')());
    mounts.bind('dirty', element(), () => fail('dirty'));
    mounts.bind('late', element(), async () => fail('late'));
    mounts.bind('late', null, () => undefined);
    mounts.bind('fine', element(), plugin('fine'));
    await settle();
    mounts.keep(['fine', 'throws', 'rejects']);
    mounts.clear();
    assert.deepEqual(log, ['throws', 'rejects', 'mount fine', 'late', 'dirty', 'clean fine']);
  });

  it('does not mount again in the same element a plugin which failed', () => {
    const el = element();
    let attempts = 0;
    const mount = () => {
      attempts += 1;
      throw new Error('no');
    };
    mounts.bind('a', el, mount);
    mounts.bind('a', el, mount);
    assert.equal(attempts, 1);
  });

  it('accepts a plugin which returns nothing, or something else than a function', async () => {
    mounts.bind('nothing', element(), () => undefined);
    mounts.bind('number', element(), () => 42);
    await settle();
    assert.doesNotThrow(() => mounts.clear());
  });
});
