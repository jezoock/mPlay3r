import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractLocalFileMetadata, parseFilenameMetadata, parseId3TagsFromBuffer } from '../src/core/metadata';
import { splitArtistTitle } from '../src/core/internal';

function buildId3v23(frames: Array<{ id: string; text: string; encoding?: number }>): ArrayBuffer {
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();

  for (const frame of frames) {
    const encoding = frame.encoding ?? 3; // UTF-8
    const textBytes = encoder.encode(frame.text);
    const frameBody = new Uint8Array(1 + textBytes.length);
    frameBody[0] = encoding;
    frameBody.set(textBytes, 1);

    const header = new Uint8Array(10);
    for (let i = 0; i < 4; i += 1) header[i] = frame.id.charCodeAt(i);
    const size = frameBody.length;
    header[4] = (size >>> 24) & 0xff;
    header[5] = (size >>> 16) & 0xff;
    header[6] = (size >>> 8) & 0xff;
    header[7] = size & 0xff;

    chunks.push(header, frameBody);
  }

  const bodyLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(10 + bodyLen);
  out[0] = 0x49; // I
  out[1] = 0x44; // D
  out[2] = 0x33; // 3
  out[3] = 3; // v2.3
  out[4] = 0;
  out[5] = 0;
  out[6] = (bodyLen >>> 21) & 0x7f;
  out[7] = (bodyLen >>> 14) & 0x7f;
  out[8] = (bodyLen >>> 7) & 0x7f;
  out[9] = bodyLen & 0x7f;

  let offset = 10;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out.buffer;
}

describe('local metadata parser (offline, zero scraping)', () => {
  it('parses track number, artist, title, and format from filenames', () => {
    assert.deepEqual(parseFilenameMetadata('/music/01 - Daft Punk - Aerodynamic.flac'), {
      artist: 'Daft Punk',
      title: 'Aerodynamic',
      format: 'FLAC',
    });

    assert.deepEqual(parseFilenameMetadata('04.boards_of_canada_-_roygbiv.mp3'), {
      artist: 'boards of canada',
      title: 'roygbiv',
      format: 'MP3',
    });

    assert.deepEqual(parseFilenameMetadata('ambient_loop.wav'), {
      title: 'ambient loop',
      format: 'WAV',
    });
  });

  it('reads local ID3v2.3 TIT2, TPE1, and TALB frames', () => {
    const buffer = buildId3v23([
      { id: 'TIT2', text: 'Around the World' },
      { id: 'TPE1', text: 'Daft Punk' },
      { id: 'TALB', text: 'Homework' },
    ]);

    assert.deepEqual(parseId3TagsFromBuffer(buffer), {
      title: 'Around the World',
      artist: 'Daft Punk',
      album: 'Homework',
    });
  });

  it('reads ID3v1 fallback tags cleanly', () => {
    const raw = new Uint8Array(128);
    const write = (offset: number, value: string) => {
      for (let i = 0; i < value.length; i += 1) raw[offset + i] = value.charCodeAt(i);
    };
    write(0, 'TAG');
    write(3, 'Windowlicker');
    write(33, 'Aphex Twin');
    write(63, 'Single');

    assert.deepEqual(parseId3TagsFromBuffer(raw.buffer), {
      title: 'Windowlicker',
      artist: 'Aphex Twin',
      album: 'Single',
    });
  });

  it('returns empty object on non-ID3 binary data without throwing', () => {
    const noise = new Uint8Array([0x00, 0xff, 0x10, 0x20]).buffer;
    assert.deepEqual(parseId3TagsFromBuffer(noise), {});
  });
});

function id3v1(title: string, artist: string, album = ''): Uint8Array {
  const tag = new Uint8Array(128);
  const write = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) tag[offset + i] = value.charCodeAt(i);
  };
  write(0, 'TAG');
  write(3, title);
  write(33, artist);
  write(63, album);
  return tag;
}

/** Records every byte range read through `file.slice()`. */
function trackReads(file: File): Array<[number, number]> {
  const reads: Array<[number, number]> = [];
  const slice = file.slice.bind(file);
  file.slice = (start = 0, end = file.size) => {
    reads.push([start, end]);
    return slice(start, end);
  };
  return reads;
}

describe('local file metadata extraction', () => {
  it('reads the ID3v1 tag at the end of a large file', async () => {
    const file = new File([new Uint8Array(200_000), id3v1('Old Title', 'Old Artist', 'Old Album')], 'noname.mp3');

    assert.deepEqual(await extractLocalFileMetadata(file), {
      title: 'Old Title',
      artist: 'Old Artist',
      album: 'Old Album',
      format: 'MP3',
    });
  });

  it('completes a partial ID3v2 tag with ID3v1, the ID3v2 values winning', async () => {
    const v2 = buildId3v23([{ id: 'TIT2', text: 'New Title' }]);
    const file = new File([v2, new Uint8Array(100_000), id3v1('Old Title', 'Old Artist')], 'noname.mp3');

    const meta = await extractLocalFileMetadata(file);
    assert.equal(meta.title, 'New Title');
    assert.equal(meta.artist, 'Old Artist');
  });

  it('reads an ID3v2 tag longer than 64 KiB (cover art before the title)', async () => {
    const v2 = buildId3v23([
      { id: 'APIC', text: 'x'.repeat(200_000) },
      { id: 'TIT2', text: 'After The Cover' },
      { id: 'TPE1', text: 'Painter' },
    ]);
    const file = new File([v2, new Uint8Array(1000)], 'noname.mp3');

    const meta = await extractLocalFileMetadata(file);
    assert.equal(meta.title, 'After The Cover');
    assert.equal(meta.artist, 'Painter');
  });

  it('never reads more than the cap when a tag announces a huge size', async () => {
    const header = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f]);
    const file = new File([header, new Uint8Array(3 * 1024 * 1024)], 'huge.mp3');
    const reads = trackReads(file);

    assert.equal((await extractLocalFileMetadata(file)).title, 'huge');
    const total = reads.reduce((sum, [start, end]) => sum + (end - start), 0);
    assert.ok(total <= 1024 * 1024 + 10 + 128, `read ${total} bytes`);
  });

  it('keeps "#", "?" and "%" in a file name and still reads its tags', async () => {
    const file = new File([buildId3v23([{ id: 'TALB', text: 'Album' }])], 'Track #1 100%25 why?.mp3');

    assert.deepEqual(await extractLocalFileMetadata(file), {
      title: 'Track #1 100%25 why?',
      artist: undefined,
      album: 'Album',
      format: 'MP3',
    });
  });

  it('separates multiple values of a text frame with "; "', () => {
    assert.equal(parseId3TagsFromBuffer(buildId3v23([{ id: 'TPE1', text: 'A\u0000B\u0000' }])).artist, 'A; B');

    // UTF-16 with one byte order mark per value, as ID3v2.4 writers do.
    const utf16 = [0x01, 0xff, 0xfe, 0x41, 0, 0, 0, 0xff, 0xfe, 0x42, 0, 0, 0];
    const tag = new Uint8Array([
      0x49,
      0x44,
      0x33,
      4,
      0,
      0,
      0,
      0,
      0,
      10 + utf16.length,
      0x54,
      0x50,
      0x45,
      0x31,
      0,
      0,
      0,
      utf16.length,
      0,
      0,
    ]);
    assert.equal(parseId3TagsFromBuffer(new Uint8Array([...tag, ...utf16]).buffer).artist, 'A; B');
  });
});

describe('splitArtistTitle', () => {
  it('splits on each of the three dashes when surrounded by spaces', () => {
    assert.deepEqual(splitArtistTitle('Daft Punk - Aerodynamic'), { artist: 'Daft Punk', title: 'Aerodynamic' });
    assert.deepEqual(splitArtistTitle('Sigur Rós – Hoppípolla'), { artist: 'Sigur Rós', title: 'Hoppípolla' });
    assert.deepEqual(splitArtistTitle('Radiohead — Creep'), { artist: 'Radiohead', title: 'Creep' });
  });

  it('splits at the first separator when there are several', () => {
    assert.deepEqual(splitArtistTitle('A - B - C'), { artist: 'A', title: 'B - C' });
  });

  it('does not split a dash without surrounding spaces', () => {
    assert.deepEqual(splitArtistTitle('boards_of_canada-roygbiv'), { title: 'boards_of_canada-roygbiv' });
    assert.deepEqual(splitArtistTitle('Artist-Title'), { title: 'Artist-Title' });
  });

  it('keeps the whole text as the title when there is no separator', () => {
    assert.deepEqual(splitArtistTitle('Just a title'), { title: 'Just a title' });
  });

  it('keeps the whole text as the title when one side is empty after trimming', () => {
    assert.deepEqual(splitArtistTitle('  - Title'), { title: '  - Title' });
    assert.deepEqual(splitArtistTitle('Artist -  '), { title: 'Artist -  ' });
  });
});
