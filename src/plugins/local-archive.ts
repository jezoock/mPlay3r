import { PluginIntegrityError, verifySha256 } from './integrity';
import { PluginValidationError } from './types';
import type { PluginManifest } from './types';
import { validatePluginManifest } from './validation';

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;

export interface ExtractedLocalPluginArchive {
  manifest: PluginManifest;
  entrySource: Uint8Array;
}

/** Upper bounds against hostile archives ("zip bombs"). */
const MAX_ENTRIES = 200;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

/** Compressed bytes are fed in small slices: a single slice can expand about a thousandfold before we get to count it. */
const INFLATE_SLICE_BYTES = 4096;

function sizeMismatch(name: string): Error {
  return new Error(`Invalid ZIP archive: entry "${name}" does not match its declared size.`);
}

/**
 * Inflates one deflate entry into `declaredSize` bytes, which the caller has checked against the limits. The output is
 * read while the input is written (waiting for the writes first deadlocks on stream backpressure), and decompression
 * stops as soon as the bytes actually produced exceed that size.
 */
async function inflateRawBytes(name: string, compressed: Uint8Array, declaredSize: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Deflate decompression is not supported in this runtime; use an uncompressed .zip or .js plugin.');
  }
  let fed = 0;
  const source = new ReadableStream<BufferSource>({
    pull(controller) {
      if (fed >= compressed.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(compressed.subarray(fed, fed + INFLATE_SLICE_BYTES)));
      fed += INFLATE_SLICE_BYTES;
    },
  });
  const reader = source.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const output = new Uint8Array(declaredSize);
  let total = 0;
  for (;;) {
    let result: ReadableStreamReadResult<Uint8Array>;
    try {
      result = await reader.read();
    } catch {
      throw new Error(`Invalid ZIP archive: entry "${name}" could not be decompressed (corrupted or truncated data).`);
    }
    if (result.done) break;
    if (total + result.value.byteLength > declaredSize) {
      // Stops the decompression; the stream is discarded, so its own outcome does not matter.
      reader.cancel().catch(() => undefined);
      throw sizeMismatch(name);
    }
    output.set(result.value, total);
    total += result.value.byteLength;
  }
  if (total !== declaredSize) {
    throw sizeMismatch(name);
  }
  return output;
}

/**
 * Zero-dependency minimal ZIP extractor supporting Stored (0) and Deflate (8) entries.
 * Reads the Central Directory safely without relying on third-party archive libraries.
 * Rejects archives over 200 entries, 10 MB per file or 20 MB unpacked, and entries whose size is not the declared one.
 */
export async function extractZipEntries(buffer: ArrayBuffer | Uint8Array): Promise<Map<string, Uint8Array>> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.byteLength < 22) {
    throw new Error('Invalid ZIP archive: file too small.');
  }

  // Locate End of Central Directory (EOCD) signature within the last 64 KB.
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === ZIP_EOCD_SIG) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: End of Central Directory record not found.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntries > MAX_ENTRIES) {
    throw new Error(`ZIP archive has too many files: the limit is ${MAX_ENTRIES} entries.`);
  }
  const decoder = new TextDecoder('utf-8');
  const files = new Map<string, Uint8Array>();

  let cursor = cdOffset;
  let unpacked = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== ZIP_CD_SIG) {
      throw new Error('Invalid ZIP archive: corrupted Central Directory entry.');
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const declaredSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const rawName = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    const normalizedName = rawName.replace(/^(\.\/)+/, '').replace(/\\/g, '/');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (normalizedName.endsWith('/') || normalizedName.includes('..')) {
      continue;
    }

    if (localHeaderOffset + 30 > bytes.byteLength || view.getUint32(localHeaderOffset, true) !== ZIP_LFH_SIG) {
      throw new Error(`Invalid ZIP archive: corrupted local header for "${normalizedName}".`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Invalid ZIP archive: entry "${normalizedName}" exceeds file bounds.`);
    }

    const slice = bytes.subarray(dataStart, dataEnd);
    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported ZIP compression method ${method} for "${normalizedName}".`);
    }
    // The declared size is checked against the limits first, then the real bytes against the declared size.
    if (declaredSize > MAX_ENTRY_BYTES) {
      throw new Error(`ZIP entry "${normalizedName}" is larger than the ${MAX_ENTRY_BYTES / 1024 / 1024} MB per-file limit.`);
    }
    unpacked += declaredSize;
    if (unpacked > MAX_ARCHIVE_BYTES) {
      throw new Error(`ZIP archive unpacks to more than the ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB limit.`);
    }
    if (method === 8) {
      files.set(normalizedName, await inflateRawBytes(normalizedName, slice, declaredSize));
    } else if (slice.byteLength === declaredSize) {
      files.set(normalizedName, new Uint8Array(slice));
    } else {
      throw sizeMismatch(normalizedName);
    }
  }

  return files;
}

/**
 * Extracts and validates a local `.zip` plugin package containing `manifest.json` and its entry ESM bundle.
 * If `manifest.json` specifies a `sha256` digest, verifies the entry bytes before returning.
 */
export async function parseLocalPluginZip(buffer: ArrayBuffer | Uint8Array): Promise<ExtractedLocalPluginArchive> {
  const entries = await extractZipEntries(buffer);
  const manifestBytes = entries.get('manifest.json');
  if (!manifestBytes) {
    throw new PluginValidationError(['ZIP archive is missing root "manifest.json"']);
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(new TextDecoder('utf-8').decode(manifestBytes));
  } catch {
    throw new PluginValidationError(['ZIP "manifest.json" contains invalid JSON']);
  }

  const check = validatePluginManifest(rawManifest);
  if (!check.valid || !check.manifest) {
    throw new PluginValidationError(check.errors);
  }
  const manifest = check.manifest;
  const entryPath = (manifest.entry || 'index.js').replace(/^(\.\/)+/, '');
  const entrySource = entries.get(entryPath);
  if (!entrySource) {
    throw new PluginValidationError([`ZIP archive is missing declared entry file "${entryPath}"`]);
  }

  if (manifest.sha256) {
    const integrity = await verifySha256(entrySource, manifest.sha256);
    if (!integrity.ok) {
      throw new PluginIntegrityError(manifest.id, integrity.expected, integrity.actual);
    }
  }

  return { manifest, entrySource };
}
