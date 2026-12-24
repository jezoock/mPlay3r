import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readLocalFile } from '../src/components/mplay3r-app/local-files';

const file = (name: string, type = '', content = 'x') => new File([content], name, { type });

describe('files chosen or dropped in the page', () => {
  it('gives an audio file a temporary address and keeps its name', async () => {
    const [track, ...others] = await readLocalFile(file('Artist - Song.mp3', 'audio/mpeg'));
    assert.match(track.src, /^blob:/);
    assert.deepEqual([track.title, track.artist, track.fileName, track.isObjectUrl], ['Song', 'Artist', 'Artist - Song.mp3', true]);
    assert.equal(others.length, 0);
    URL.revokeObjectURL(track.src);
  });

  it('knows an audio file by its extension or its type, whatever is in its name', async () => {
    for (const item of [file('live #1?.flac'), file('recording', 'audio/webm')]) {
      const [track] = await readLocalFile(item);
      assert.equal(track.fileName, item.name);
      URL.revokeObjectURL(track.src);
    }
  });

  it('reads the entries of a playlist', async () => {
    const tracks = await readLocalFile(
      file('mix #2.m3u', '', '#EXTM3U\n#EXTINF:12,One\nhttps://example.org/1.mp3\nhttps://example.org/2.mp3\n'),
    );
    assert.deepEqual(
      tracks.map(track => track.src),
      ['https://example.org/1.mp3', 'https://example.org/2.mp3'],
    );
    assert.deepEqual([tracks[0].title, tracks[0].duration, tracks[0].isObjectUrl], ['One', 12, undefined]);
  });

  it('finds nothing in another file', async () => {
    assert.deepEqual(await readLocalFile(file('notes.txt', 'text/plain')), []);
  });

  it('reports a file which cannot be read any more, without creating an address for it', async t => {
    const createObjectURL = t.mock.method(URL, 'createObjectURL');
    const gone = file('gone.mp3');
    gone.slice = () => ({ arrayBuffer: () => Promise.reject(new Error('gone')) }) as unknown as Blob;
    await assert.rejects(readLocalFile(gone), /gone/);
    assert.equal(createObjectURL.mock.callCount(), 0);
  });
});
