import { extractLocalFileMetadata, isAudioFilename, isPlaylistFilename, parsePlaylistContent } from '../../core';
import type { TrackInput } from '../../core';

/**
 * The tracks of a file chosen or dropped in the page: those of a playlist, one for an audio file, none for any other.
 * Rejects if the file cannot be read.
 */
export async function readLocalFile(file: File): Promise<TrackInput[]> {
  // `#` and `?` are part of a file name: they must not hide its extension.
  const name = file.name.replace(/[#?]/g, '_');
  if (isPlaylistFilename(name)) {
    return parsePlaylistContent(await file.text(), name);
  }
  if (!isAudioFilename(name) && !file.type.startsWith('audio/')) {
    return [];
  }
  // Fails for a file deleted or forbidden since it was chosen; the tag reader would not say so.
  await file.slice(0, 1).arrayBuffer();
  const meta = await extractLocalFileMetadata(file);
  return [
    {
      src: URL.createObjectURL(file),
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      format: meta.format,
      fileName: file.name,
      isObjectUrl: true,
    },
  ];
}
