use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

/// User-supplied text tag patch for an authorized local MP3 file.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTagPatch {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
}

/// Result returned after atomically writing an ID3v2 tag to disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteAudioTagsResult {
    pub path: String,
    pub updated_frames: Vec<String>,
    pub bytes_written: usize,
}

/// Decoded ID3v2 text frames (used for verification and tests).
#[cfg(test)]
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DecodedId3Tags {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
}

/// Maximum accepted ID3v2 header size (32 MB) to prevent unbounded allocations on malformed files.
const MAX_ID3V2_TAG_BYTES: usize = 32 * 1024 * 1024;

pub fn is_mp3_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("mp3"))
        .unwrap_or(false)
}

fn decode_syncsafe_u32(bytes: &[u8]) -> u32 {
    ((u32::from(bytes[0] & 0x7f)) << 21)
        | ((u32::from(bytes[1] & 0x7f)) << 14)
        | ((u32::from(bytes[2] & 0x7f)) << 7)
        | u32::from(bytes[3] & 0x7f)
}

fn encode_syncsafe_u32(val: u32) -> [u8; 4] {
    [
        ((val >> 21) & 0x7f) as u8,
        ((val >> 14) & 0x7f) as u8,
        ((val >> 7) & 0x7f) as u8,
        (val & 0x7f) as u8,
    ]
}

fn encode_id3v23_utf16le_frame(frame_id: &[u8; 4], text: &str) -> Vec<u8> {
    let utf16: Vec<u16> = text.encode_utf16().collect();
    // 1 byte encoding (0x01 = UTF-16 with BOM) + 2 bytes LE BOM + 2 bytes per UTF-16 code unit.
    let payload_len = 1 + 2 + utf16.len() * 2;
    let mut frame = Vec::with_capacity(10 + payload_len);
    frame.extend_from_slice(frame_id);
    frame.extend_from_slice(&(payload_len as u32).to_be_bytes());
    frame.extend_from_slice(&[0x00, 0x00]); // frame flags
    frame.push(0x01); // UTF-16 with BOM
    frame.extend_from_slice(&[0xff, 0xfe]); // UTF-16LE BOM
    for unit in utf16 {
        frame.extend_from_slice(&unit.to_le_bytes());
    }
    frame
}

/// UTF-8 never contains `0xff`, so the frame is identical with and without unsynchronisation. The
/// flag only has to agree with the tag header.
fn encode_id3v24_utf8_frame(frame_id: &[u8; 4], text: &str, unsynchronised: bool) -> Vec<u8> {
    let mut frame = Vec::with_capacity(11 + text.len());
    frame.extend_from_slice(frame_id);
    frame.extend_from_slice(&encode_syncsafe_u32(text.len() as u32 + 1));
    frame.extend_from_slice(&[0x00, if unsynchronised { 0x02 } else { 0x00 }]);
    frame.push(0x03); // UTF-8
    frame.extend_from_slice(text.as_bytes());
    frame
}

/// How the frames of a tag are laid out in the file.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FrameLayout {
    /// 3-byte identifiers and sizes, no flags. Frames are converted to ID3v2.3.
    V22,
    V23,
    V24,
    /// ID3v2.4 with plain instead of syncsafe sizes, as written by old iTunes versions.
    V24PlainSizes,
}

/// Everything that has to survive an edit of the tag at the start of the file.
struct ExistingTag {
    /// Version of the rewritten tag: 3, or 4 when the file already used ID3v2.4.
    major: u8,
    /// Header flags of the rewritten tag.
    flags: u8,
    /// Serialized frames that the patch does not replace.
    frames: Vec<u8>,
    /// Number of zero bytes after the last frame, kept in case that frame understates its size.
    padding: usize,
    audio_offset: usize,
}

fn is_syncsafe(bytes: &[u8]) -> bool {
    bytes.iter().all(|b| b & 0x80 == 0)
}

/// Reverts whole-tag unsynchronisation (`FF 00` -> `FF`). Returns `None` when the data cannot have
/// been unsynchronised, because it still contains a false MPEG synchronisation.
fn remove_unsynchronisation(data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(data.len());
    let mut bytes = data.iter().copied();
    while let Some(byte) = bytes.next() {
        out.push(byte);
        if byte == 0xff {
            match bytes.next() {
                None | Some(0) => {}
                Some(next) if next >= 0xe0 => return None,
                Some(next) => out.push(next),
            }
        }
    }
    Some(out)
}

/// ID3v2.3 counterpart of an ID3v2.2 frame whose payload has the same layout (except `PIC`).
fn v23_id_for_v22(id: &[u8]) -> Option<[u8; 4]> {
    // `CRM` (encrypted meta frame) and `LNK` (which embeds a 3-byte identifier) have no equivalent.
    Some(*match id {
        b"BUF" => b"RBUF",
        b"CNT" => b"PCNT",
        b"COM" => b"COMM",
        b"CRA" => b"AENC",
        b"EQU" => b"EQUA",
        b"ETC" => b"ETCO",
        b"GEO" => b"GEOB",
        b"IPL" => b"IPLS",
        b"MCI" => b"MCDI",
        b"MLL" => b"MLLT",
        b"PIC" => b"APIC",
        b"POP" => b"POPM",
        b"REV" => b"RVRB",
        b"RVA" => b"RVAD",
        b"SLT" => b"SYLT",
        b"STC" => b"SYTC",
        b"TAL" => b"TALB",
        b"TBP" => b"TBPM",
        b"TCM" => b"TCOM",
        b"TCO" => b"TCON",
        b"TCR" => b"TCOP",
        b"TDA" => b"TDAT",
        b"TDY" => b"TDLY",
        b"TEN" => b"TENC",
        b"TFT" => b"TFLT",
        b"TIM" => b"TIME",
        b"TKE" => b"TKEY",
        b"TLA" => b"TLAN",
        b"TLE" => b"TLEN",
        b"TMT" => b"TMED",
        b"TOA" => b"TOPE",
        b"TOF" => b"TOFN",
        b"TOL" => b"TOLY",
        b"TOR" => b"TORY",
        b"TOT" => b"TOAL",
        b"TP1" => b"TPE1",
        b"TP2" => b"TPE2",
        b"TP3" => b"TPE3",
        b"TP4" => b"TPE4",
        b"TPA" => b"TPOS",
        b"TPB" => b"TPUB",
        b"TRC" => b"TSRC",
        b"TRD" => b"TRDA",
        b"TRK" => b"TRCK",
        b"TSI" => b"TSIZ",
        b"TSS" => b"TSSE",
        b"TT1" => b"TIT1",
        b"TT2" => b"TIT2",
        b"TT3" => b"TIT3",
        b"TXT" => b"TEXT",
        b"TXX" => b"TXXX",
        b"TYE" => b"TYER",
        b"UFI" => b"UFID",
        b"ULT" => b"USLT",
        b"WAF" => b"WOAF",
        b"WAR" => b"WOAR",
        b"WAS" => b"WOAS",
        b"WCM" => b"WCOM",
        b"WCP" => b"WCOP",
        b"WPB" => b"WPUB",
        b"WXX" => b"WXXX",
        // Common iTunes extensions.
        b"GP1" => b"GRP1",
        b"TCP" => b"TCMP",
        b"TS2" => b"TSO2",
        b"TSA" => b"TSOA",
        b"TSC" => b"TSOC",
        b"TSP" => b"TSOP",
        b"TST" => b"TSOT",
        _ => return None,
    })
}

/// Converts an ID3v2.2 payload to ID3v2.3. Only the image format of `PIC` differs, but text must
/// use one of the two encodings that both versions share.
fn convert_v22_payload<'a>(id: &str, data: &'a [u8]) -> Result<Cow<'a, [u8]>, String> {
    let has_encoding = id.starts_with('T')
        || matches!(id, "COM" | "GEO" | "GP1" | "IPL" | "PIC" | "SLT" | "ULT" | "WXX");
    if has_encoding && data.first().is_some_and(|&encoding| encoding > 1) {
        return Err(format!("field {id} uses an unknown text encoding"));
    }
    if id != "PIC" || data.is_empty() {
        return Ok(Cow::Borrowed(data));
    }
    if data.len() < 6 {
        return Err("field PIC is truncated".to_string());
    }
    let mime: &[u8] = match &data[1..4].to_ascii_uppercase()[..] {
        b"PNG" => b"image/png",
        b"JPG" => b"image/jpeg",
        b"GIF" => b"image/gif",
        b"BMP" => b"image/bmp",
        b"-->" => b"-->", // The picture is a link.
        _ => return Err("field PIC uses an unknown image format".to_string()),
    };
    Ok(Cow::Owned([&data[..1], mime, b"\0", &data[4..]].concat()))
}

/// Serializes every frame of `body` except the `replaced` ones to `out`, and returns the padding
/// length. Fails instead of skipping anything it does not understand.
fn copy_frames(
    body: &[u8],
    layout: FrameLayout,
    replaced: &[[u8; 4]],
    out: &mut Vec<u8>,
) -> Result<usize, String> {
    let (id_len, header_len) = if layout == FrameLayout::V22 { (3, 6) } else { (4, 10) };
    let mut rest = body;
    while rest.iter().any(|&b| b != 0) {
        let position = body.len() - rest.len();
        let id = rest
            .get(..header_len)
            .and_then(|header| std::str::from_utf8(&header[..id_len]).ok())
            .filter(|id| id.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
            .ok_or_else(|| format!("it contains an unreadable field at byte {position}"))?;

        let size_bytes = &rest[id_len..2 * id_len];
        if layout == FrameLayout::V24 && !is_syncsafe(size_bytes) {
            return Err(format!("field {id} has an invalid size"));
        }
        let bits = if layout == FrameLayout::V24 { 7 } else { 8 };
        let size = size_bytes
            .iter()
            .fold(0usize, |size, &b| (size << bits) | usize::from(b));
        let data = rest[header_len..]
            .get(..size)
            .ok_or_else(|| format!("field {id} is longer than the tag"))?;
        let flags = if layout == FrameLayout::V22 { [0, 0] } else { [rest[8], rest[9]] };
        rest = &rest[header_len + size..];

        let (new_id, data) = if layout == FrameLayout::V22 {
            let new_id = v23_id_for_v22(id.as_bytes())
                .ok_or_else(|| format!("field {id} has no ID3v2.3 equivalent"))?;
            (new_id, convert_v22_payload(id, data)?)
        } else {
            let id = id.as_bytes();
            ([id[0], id[1], id[2], id[3]], Cow::Borrowed(data))
        };
        if replaced.contains(&new_id) {
            continue;
        }
        let new_size = data.len() as u32;
        out.extend_from_slice(&new_id);
        out.extend_from_slice(&match layout {
            FrameLayout::V22 | FrameLayout::V23 => new_size.to_be_bytes(),
            FrameLayout::V24 | FrameLayout::V24PlainSizes => encode_syncsafe_u32(new_size),
        });
        out.extend_from_slice(&flags);
        out.extend_from_slice(&data);
    }
    Ok(rest.len())
}

/// Length of the extended header (CRC, padding size, restrictions). It describes the old tag, so it
/// is dropped rather than copied.
fn extended_header_len(body: &[u8], major: u8) -> Option<usize> {
    let size = body.first_chunk::<4>()?;
    let len = if major == 4 {
        is_syncsafe(size)
            .then(|| decode_syncsafe_u32(size) as usize)
            .filter(|&len| len >= 6)?
    } else {
        // The ID3v2.3 size excludes itself: 6 bytes, or 10 with a CRC.
        4 + Some(u32::from_be_bytes(*size)).filter(|size| matches!(size, 6 | 10))? as usize
    };
    (len <= body.len()).then_some(len)
}

/// Reads the ID3v2 tag at the start of `bytes`, leaving out the `replaced` frames.
///
/// ID3v2.3 and ID3v2.4 frames are copied verbatim into a tag of the same version, which keeps even
/// compressed, encrypted or unknown ones. ID3v2.2 is converted to ID3v2.3. Whatever cannot be kept
/// is an error: the caller must then leave the file alone.
fn read_existing_tag(bytes: &[u8], replaced: &[[u8; 4]]) -> Result<ExistingTag, String> {
    if !bytes.starts_with(b"ID3") {
        return Ok(ExistingTag {
            major: 3,
            flags: 0,
            frames: Vec::new(),
            padding: 0,
            audio_offset: 0,
        });
    }
    let header = bytes
        .first_chunk::<10>()
        .ok_or("its header is truncated")?;
    let (major, flags) = (header[3], header[5]);
    let known_flags = match major {
        2 if flags & 0x40 != 0 => return Err("it is a compressed ID3v2.2 tag".to_string()),
        2 => 0x80,
        3 => 0xe0,
        4 => 0xf0,
        _ => return Err(format!("it uses the unsupported version 2.{major}")),
    };
    if flags & !known_flags != 0 {
        return Err("it uses unknown header flags".to_string());
    }
    if !is_syncsafe(&header[6..]) {
        return Err("the tag size is invalid".to_string());
    }
    let tag_size = decode_syncsafe_u32(&header[6..]) as usize;
    if tag_size > MAX_ID3V2_TAG_BYTES {
        return Err("it is larger than the 32 MB limit".to_string());
    }
    let mut audio_offset = 10 + tag_size;
    let raw_body = bytes
        .get(10..audio_offset)
        .ok_or("it is longer than the file")?;
    if major == 4 && flags & 0x10 != 0 {
        if !bytes[audio_offset..].starts_with(b"3DI") || bytes.len() < audio_offset + 10 {
            return Err("its footer is missing".to_string());
        }
        audio_offset += 10;
    }

    // ID3v2.4 unsynchronises each frame separately, so its frames can be copied as they are.
    let decoded = if major < 4 && flags & 0x80 != 0 {
        Cow::Owned(remove_unsynchronisation(raw_body).ok_or("its unsynchronisation is invalid")?)
    } else {
        Cow::Borrowed(raw_body)
    };
    let mut body = &decoded[..];
    if major > 2 && flags & 0x40 != 0 {
        let len = extended_header_len(body, major).ok_or("its extended header is invalid")?;
        body = &body[len..];
    }

    let mut frames = Vec::new();
    let layout = match major {
        2 => FrameLayout::V22,
        3 => FrameLayout::V23,
        _ => FrameLayout::V24,
    };
    let mut outcome = copy_frames(body, layout, replaced, &mut frames);
    if outcome.is_err() && layout == FrameLayout::V24 {
        frames.clear();
        // Report the original problem if plain sizes do not make sense either.
        outcome = copy_frames(body, FrameLayout::V24PlainSizes, replaced, &mut frames).or(outcome);
    }
    Ok(ExistingTag {
        major: major.max(3),
        // Keep "experimental", and "unsynchronised" where frames still are.
        flags: flags & if major == 4 { 0xa0 } else { 0x20 },
        frames,
        padding: outcome?,
        audio_offset,
    })
}

/// Builds a fresh MP3 byte buffer whose ID3v2 tag contains patched `TIT2`/`TPE1`/`TALB` frames plus
/// all untouched existing frames, followed by the exact original audio payload.
///
/// The tag is ID3v2.3, or ID3v2.4 when the file already uses it: copying ID3v2.4 frames verbatim is
/// lossless, whereas ID3v2.3 cannot express all of them.
pub fn apply_id3v2_patch_to_bytes(
    original: &[u8],
    patch: &AudioTagPatch,
) -> Result<(Vec<u8>, Vec<String>), String> {
    let mut patched_frames: Vec<([u8; 4], String)> = Vec::new();
    if let Some(title) = patch.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        patched_frames.push((*b"TIT2", title.to_string()));
    }
    if let Some(artist) = patch.artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        patched_frames.push((*b"TPE1", artist.to_string()));
    }
    if let Some(album) = patch.album.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        patched_frames.push((*b"TALB", album.to_string()));
    }

    if patched_frames.is_empty() {
        return Err("At least one non-empty tag field (title, artist, or album) is required.".to_string());
    }

    let replaced: Vec<[u8; 4]> = patched_frames.iter().map(|(id, _)| *id).collect();
    let existing = read_existing_tag(original, &replaced).map_err(|reason| {
        format!("The file was left unchanged because its ID3v2 tag cannot be updated safely: {reason}.")
    })?;

    let mut body = Vec::new();
    let mut updated_names = Vec::with_capacity(patched_frames.len());
    for (frame_id, text) in &patched_frames {
        body.extend_from_slice(&if existing.major == 4 {
            encode_id3v24_utf8_frame(frame_id, text, existing.flags & 0x80 != 0)
        } else {
            encode_id3v23_utf16le_frame(frame_id, text)
        });
        updated_names.push(String::from_utf8_lossy(frame_id).to_string());
    }
    body.extend_from_slice(&existing.frames);
    body.resize(body.len() + existing.padding, 0);

    if body.len() > MAX_ID3V2_TAG_BYTES {
        return Err("Resulting ID3v2 tag exceeds maximum allowed size.".to_string());
    }

    let audio_payload = &original[existing.audio_offset..];
    let mut output = Vec::with_capacity(10 + body.len() + audio_payload.len());
    output.extend_from_slice(b"ID3");
    output.extend_from_slice(&[existing.major, 0, existing.flags]);
    output.extend_from_slice(&encode_syncsafe_u32(body.len() as u32));
    output.extend_from_slice(&body);
    output.extend_from_slice(audio_payload);

    Ok((output, updated_names))
}

/// Creates a new temporary file next to `target`, never reusing (or following) an existing one.
fn create_temp_sibling(target: &Path) -> Result<(File, PathBuf), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "Target audio path has no parent directory.".to_string())?;
    let pid = std::process::id();
    let mut attempt = 0;
    loop {
        let path = parent.join(format!(".mplay3r.{pid}.{attempt}.tmp"));
        match File::create_new(&path) {
            Ok(file) => return Ok((file, path)),
            // Left behind by a crash, or in use by another instance.
            Err(err) if err.kind() == ErrorKind::AlreadyExists && attempt < 100 => attempt += 1,
            Err(err) => return Err(format!("Failed to write temporary MP3 file: {err}")),
        }
    }
}

/// Atomically updates ID3v2 tags on an already-authorized canonical MP3 file path.
///
/// On any error the original file is left untouched and the temporary file is removed.
pub fn write_mp3_id3v2_tags(
    canonical_path: &Path,
    patch: &AudioTagPatch,
) -> Result<WriteAudioTagsResult, String> {
    // Two overlapping read-modify-write cycles on one file would lose the first edit.
    static WRITE_LOCK: Mutex<()> = Mutex::new(());

    if !is_mp3_path(canonical_path) {
        return Err("ID3v2 tag writing currently supports MP3 files only.".to_string());
    }
    let _guard = WRITE_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    let original = fs::read(canonical_path).map_err(|e| format!("Failed to read MP3 file: {e}"))?;
    let (updated_bytes, updated_frames) = apply_id3v2_patch_to_bytes(&original, patch)?;

    let (mut tmp_file, tmp_path) = create_temp_sibling(canonical_path)?;
    let write_res = tmp_file
        .write_all(&updated_bytes)
        .and_then(|()| tmp_file.sync_all());
    drop(tmp_file); // Windows cannot rename or remove an open file.

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write temporary MP3 file: {err}"));
    }

    if let Err(err) = fs::rename(&tmp_path, canonical_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to atomically replace MP3 file: {err}"));
    }

    Ok(WriteAudioTagsResult {
        path: canonical_path.to_string_lossy().to_string(),
        updated_frames,
        bytes_written: updated_bytes.len(),
    })
}

/// Decodes `TIT2`, `TPE1`, and `TALB` text frames from an ID3v2.3/v2.4 buffer (for round-trip checks).
#[cfg(test)]
pub fn decode_id3v2_tags(bytes: &[u8]) -> DecodedId3Tags {
    let mut out = DecodedId3Tags::default();
    if bytes.len() < 10 || &bytes[0..3] != b"ID3" {
        return out;
    }
    let major = bytes[3];
    let tag_size = decode_syncsafe_u32(&bytes[6..10]) as usize;
    let limit = (10 + tag_size).min(bytes.len());
    let mut offset = 10usize;

    while offset + 10 <= limit {
        if bytes[offset] == 0 {
            break;
        }
        let id = &bytes[offset..offset + 4];
        let size = if major == 4 {
            decode_syncsafe_u32(&bytes[offset + 4..offset + 8]) as usize
        } else {
            u32::from_be_bytes([
                bytes[offset + 4],
                bytes[offset + 5],
                bytes[offset + 6],
                bytes[offset + 7],
            ]) as usize
        };
        offset += 10;
        if size == 0 || offset + size > limit {
            break;
        }
        let data = &bytes[offset..offset + size];
        if id == b"TIT2" || id == b"TPE1" || id == b"TALB" {
            if let Some(decoded) = decode_text_frame(data) {
                match id {
                    b"TIT2" => out.title = Some(decoded),
                    b"TPE1" => out.artist = Some(decoded),
                    b"TALB" => out.album = Some(decoded),
                    _ => {}
                }
            }
        }
        offset += size;
    }
    out
}

#[cfg(test)]
fn decode_text_frame(data: &[u8]) -> Option<String> {
    if data.len() < 2 {
        return None;
    }
    let enc = data[0];
    let payload = &data[1..];
    let text = match enc {
        0 => payload.iter().map(|&b| b as char).collect::<String>(),
        1 => {
            let (is_be, slice) = if payload.len() >= 2 && payload[0] == 0xfe && payload[1] == 0xff {
                (true, &payload[2..])
            } else if payload.len() >= 2 && payload[0] == 0xff && payload[1] == 0xfe {
                (false, &payload[2..])
            } else {
                (false, payload)
            };
            let units: Vec<u16> = slice
                .as_chunks::<2>()
                .0
                .iter()
                .map(|c| {
                    if is_be {
                        u16::from_be_bytes([c[0], c[1]])
                    } else {
                        u16::from_le_bytes([c[0], c[1]])
                    }
                })
                .collect();
            String::from_utf16_lossy(&units)
        }
        3 => String::from_utf8_lossy(payload).to_string(),
        _ => return None,
    };
    let clean = text.trim_matches('\0').trim().to_string();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mplay3r_tags_{prefix}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn writes_unicode_id3v23_to_tagless_mp3_and_preserves_audio_payload_verbatim() {
        let dir = temp_dir("tagless");
        let mp3 = dir.join("track.mp3");
        // Fake MPEG frame sync payload
        let raw_audio = b"\xff\xfb\x90\x64AUDIO_FRAME_DATA_0123456789";
        fs::write(&mp3, raw_audio).unwrap();

        let res = write_mp3_id3v2_tags(
            &mp3,
            &AudioTagPatch {
                title: Some("Été — Cœur d'Amour".to_string()),
                artist: Some("Daft Punk".to_string()),
                album: Some("Discovery (Édition Spéciale)".to_string()),
            },
        )
        .expect("should write ID3v2.3 tags");

        assert_eq!(res.updated_frames, vec!["TIT2", "TPE1", "TALB"]);
        let written = fs::read(&mp3).unwrap();
        assert_eq!(&written[0..5], b"ID3\x03\x00");
        assert!(written.ends_with(raw_audio));

        let decoded = decode_id3v2_tags(&written);
        assert_eq!(decoded.title.as_deref(), Some("Été — Cœur d'Amour"));
        assert_eq!(decoded.artist.as_deref(), Some("Daft Punk"));
        assert_eq!(decoded.album.as_deref(), Some("Discovery (Édition Spéciale)"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn partial_tag_update_preserves_untouched_frames_and_existing_tags() {
        let dir = temp_dir("partial");
        let mp3 = dir.join("existing.mp3");
        let raw_audio = b"\xff\xfb\x90\x00RAW_PAYLOAD";

        // Build an initial ID3v2.3 file containing TIT2, TPE1, TALB, plus a custom COMM frame.
        let mut init_frames = Vec::new();
        init_frames.extend_from_slice(&encode_id3v23_utf16le_frame(b"TIT2", "Old Title"));
        init_frames.extend_from_slice(&encode_id3v23_utf16le_frame(b"TPE1", "Air"));
        init_frames.extend_from_slice(&encode_id3v23_utf16le_frame(b"TALB", "Moon Safari"));
        // Custom COMM frame (non-patched)
        let comm_payload = b"\x00eng\x00Kept Comment";
        init_frames.extend_from_slice(b"COMM");
        init_frames.extend_from_slice(&(comm_payload.len() as u32).to_be_bytes());
        init_frames.extend_from_slice(&[0, 0]);
        init_frames.extend_from_slice(comm_payload);

        let mut initial_file = Vec::new();
        initial_file.extend_from_slice(b"ID3\x03\x00\x00");
        initial_file.extend_from_slice(&encode_syncsafe_u32(init_frames.len() as u32));
        initial_file.extend_from_slice(&init_frames);
        initial_file.extend_from_slice(raw_audio);
        fs::write(&mp3, &initial_file).unwrap();

        let res = write_mp3_id3v2_tags(
            &mp3,
            &AudioTagPatch {
                title: Some("La Femme d'Argent".to_string()),
                artist: None,
                album: None,
            },
        )
        .unwrap();

        assert_eq!(res.updated_frames, vec!["TIT2"]);
        let updated = fs::read(&mp3).unwrap();
        assert!(updated.ends_with(raw_audio));
        // Existing COMM comment frame must still be present verbatim.
        assert!(updated.windows(b"Kept Comment".len()).any(|w| w == b"Kept Comment"));

        let decoded = decode_id3v2_tags(&updated);
        assert_eq!(decoded.title.as_deref(), Some("La Femme d'Argent"));
        assert_eq!(decoded.artist.as_deref(), Some("Air"));
        assert_eq!(decoded.album.as_deref(), Some("Moon Safari"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_non_mp3_files_and_empty_tag_patches() {
        let dir = temp_dir("reject");
        let flac = dir.join("song.flac");
        let mp3 = dir.join("song.mp3");
        fs::write(&flac, b"fLaC").unwrap();
        fs::write(&mp3, b"\xff\xfb\x90").unwrap();

        assert!(write_mp3_id3v2_tags(
            &flac,
            &AudioTagPatch {
                title: Some("Nope".to_string()),
                ..Default::default()
            }
        )
        .is_err());

        assert!(write_mp3_id3v2_tags(&mp3, &AudioTagPatch::default()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    // ---- Lossless rewriting of existing tags -------------------------------------------------

    /// Contains `FF E0`-like and `FF 00` runs, so any (de)unsynchronisation mistake shows up.
    const PICTURE: &[u8] = b"\x89PNG\r\n\xff\xfb\x00\xff\x00\x01\xff\xff\xe0\x00\x00PIXELS\xff";
    const AUDIO: &[u8] = b"\xff\xfb\x90\x64\x00\xff\x00ID3\x00AUDIO\xff\xff\x00TAGtrailer";

    fn new_title() -> AudioTagPatch {
        AudioTagPatch {
            title: Some("Nouveau Été".to_string()),
            ..Default::default()
        }
    }

    fn tag(major: u8, flags: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![b'I', b'D', b'3', major, 0, flags];
        out.extend_from_slice(&encode_syncsafe_u32(body.len() as u32));
        out.extend_from_slice(body);
        out
    }

    fn with_audio(mut tag: Vec<u8>) -> Vec<u8> {
        tag.extend_from_slice(AUDIO);
        tag
    }

    fn frame22(id: &str, data: &[u8]) -> Vec<u8> {
        let mut out = id.as_bytes().to_vec();
        out.extend_from_slice(&(data.len() as u32).to_be_bytes()[1..]);
        out.extend_from_slice(data);
        out
    }

    fn frame23(id: &str, flags: [u8; 2], data: &[u8]) -> Vec<u8> {
        let mut out = id.as_bytes().to_vec();
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(&flags);
        out.extend_from_slice(data);
        out
    }

    fn frame24(id: &str, flags: [u8; 2], data: &[u8]) -> Vec<u8> {
        let mut out = frame23(id, flags, data);
        out[4..8].copy_from_slice(&encode_syncsafe_u32(data.len() as u32));
        out
    }

    fn unsynchronise(data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        for (i, &b) in data.iter().enumerate() {
            out.push(b);
            if b == 0xff && data.get(i + 1).is_none_or(|&n| n == 0 || n >= 0xe0) {
                out.push(0);
            }
        }
        out
    }

    fn cat(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }

    type Frame = (String, [u8; 2], Vec<u8>);

    /// Strict reader for the tags produced by the writer: returns every frame, then the audio.
    fn read_back(file: &[u8]) -> (u8, u8, Vec<Frame>, Vec<u8>) {
        assert_eq!(&file[..3], b"ID3");
        let (major, flags) = (file[3], file[5]);
        assert_eq!(flags & 0x50, 0, "no extended header or footer is ever written");
        assert!(file[6..10].iter().all(|b| b & 0x80 == 0));
        let end = 10 + decode_syncsafe_u32(&file[6..10]) as usize;
        let mut frames = Vec::new();
        let mut at = 10;
        while at < end && file[at] != 0 {
            let size_bytes = [file[at + 4], file[at + 5], file[at + 6], file[at + 7]];
            let size = if major == 4 {
                assert!(size_bytes.iter().all(|b| b & 0x80 == 0));
                decode_syncsafe_u32(&size_bytes) as usize
            } else {
                u32::from_be_bytes(size_bytes) as usize
            };
            assert!(at + 10 + size <= end);
            frames.push((
                String::from_utf8(file[at..at + 4].to_vec()).unwrap(),
                [file[at + 8], file[at + 9]],
                file[at + 10..at + 10 + size].to_vec(),
            ));
            at += 10 + size;
        }
        assert!(file[at..end].iter().all(|&b| b == 0));
        (major, flags, frames, file[end..].to_vec())
    }

    fn frame(id: &str, flags: [u8; 2], data: &[u8]) -> Frame {
        (id.to_string(), flags, data.to_vec())
    }

    /// Writes `original` to disk, patches its title and returns the resulting file.
    fn rewrite_title(name: &str, original: &[u8]) -> Vec<u8> {
        let dir = temp_dir(name);
        let mp3 = dir.join("track.mp3");
        fs::write(&mp3, original).unwrap();
        let res = write_mp3_id3v2_tags(&mp3, &new_title()).expect("the title should be written");
        assert_eq!(res.updated_frames, vec!["TIT2"]);
        let written = fs::read(&mp3).unwrap();
        assert_eq!(res.bytes_written, written.len());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "no temporary file may remain");
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(decode_id3v2_tags(&written).title.as_deref(), Some("Nouveau Été"));
        written
    }

    /// Checks that a file is refused, left byte-identical, and that no temporary file remains.
    #[track_caller]
    fn assert_refused(original: &[u8], expected_reason: &str) {
        let dir = temp_dir("refused");
        let mp3 = dir.join("track.mp3");
        fs::write(&mp3, original).unwrap();
        let outcome = write_mp3_id3v2_tags(&mp3, &new_title());
        let after = fs::read(&mp3).unwrap();
        let entries = fs::read_dir(&dir).unwrap().count();
        fs::remove_dir_all(&dir).unwrap();
        let err = outcome.expect_err("the file should be refused");
        assert!(err.contains(expected_reason), "unexpected message: {err}");
        assert_eq!(after, original);
        assert_eq!(entries, 1);
    }

    fn v23_frames() -> Vec<Frame> {
        vec![
            frame("APIC", [0, 0], &cat(&[b"\x00image/png\x00\x03Cover\x00", PICTURE])),
            frame("COMM", [0, 0], b"\x01fra\xff\xfe\x00\x00\xff\xfe\xc9\x00t\x00\xe9\x00"),
            frame("TXXX", [0, 0], b"\x00MOOD\x00Calm"),
        ]
    }

    #[test]
    fn unsynchronised_v23_tag_keeps_every_other_frame() {
        let mut body = frame23("TIT2", [0, 0], b"\x00Old");
        for (id, flags, data) in v23_frames() {
            body.extend(frame23(&id, flags, &data));
        }
        let original = with_audio(tag(3, 0x80, &unsynchronise(&body)));

        let (major, flags, frames, audio) = read_back(&rewrite_title("v23_unsync", &original));
        assert_eq!((major, flags), (3, 0));
        assert_eq!(frames[0].0, "TIT2");
        assert_eq!(frames[1..], v23_frames());
        assert_eq!(audio, AUDIO);
    }

    #[test]
    fn unsynchronised_v23_tag_accepts_a_final_unstuffed_ff() {
        let mut body = unsynchronise(&frame23("APIC", [0, 0], &v23_frames()[0].2));
        assert_eq!(body.pop(), Some(0));
        let written = rewrite_title("v23_unsync_end", &with_audio(tag(3, 0x80, &body)));
        assert_eq!(read_back(&written).2[1..], v23_frames()[..1]);
    }

    #[test]
    fn v23_extended_header_is_dropped_but_flags_empty_and_opaque_frames_are_kept() {
        // Compressed/encrypted/grouped v2.3 frames stay valid as-is in a v2.3 tag.
        let kept = vec![
            frame("TCON", [0, 0], b""),
            frame("PRIV", [0x20, 0x80], b"\x00\x00\x00\x10zlib-data"),
            frame("PRIV", [0x40, 0x60], b"\x80\x01secret"),
        ];
        // Extended header with a CRC, which would be stale after the edit.
        let mut body = b"\x00\x00\x00\x0a\x80\x00\x00\x00\x00\x20\xde\xad\xbe\xef".to_vec();
        for (id, flags, data) in &kept {
            body.extend(frame23(id, *flags, data));
        }
        body.extend([0; 32]);

        let written = rewrite_title("v23_ext", &with_audio(tag(3, 0x60, &body)));
        let (major, flags, frames, audio) = read_back(&written);
        assert_eq!((major, flags), (3, 0x20));
        assert_eq!(frames[1..], kept);
        assert_eq!(audio, AUDIO);
    }

    fn v24_frames() -> Vec<Frame> {
        vec![
            // UTF-8 and UTF-16BE text only exist in v2.4.
            frame("APIC", [0, 0], &cat(&[b"\x03image/png\x00\x03Caf\xc3\xa9\x00", PICTURE])),
            frame("COMM", [0x20, 0], b"\x02fra\x00\x00\x00\xc9\x00t\x00\xe9"),
            frame("TXXX", [0, 0], b"\x03MOOD\x00Calme \xe2\x99\xab"),
            frame("TDRC", [0, 0], b"\x032001-03-12T21:30"),
            frame("TPE1", [0, 0], b"\x03Air\x00Beck"),
            // Per-frame unsynchronisation + data length indicator, then a compressed frame.
            frame("PRIV", [0, 0x03], b"\x00\x00\x00\x04me\x00\xff\x00"),
            frame("PRIV", [0, 0x49], b"\x81\x00\x00\x00\x40zlib-data"),
            // Larger than 127 bytes, so that syncsafe and plain sizes differ.
            frame("GEOB", [0, 0], &[0x41; 700]),
        ]
    }

    #[test]
    fn v24_tag_stays_v24_with_every_other_frame_verbatim() {
        let mut body = frame24("TIT2", [0, 0], b"\x03Old");
        for (id, flags, data) in v24_frames() {
            body.extend(frame24(&id, flags, &data));
        }
        body.extend([0; 40]);
        let original = with_audio(tag(4, 0, &body));

        let (major, flags, frames, audio) = read_back(&rewrite_title("v24", &original));
        assert_eq!((major, flags), (4, 0));
        assert_eq!(frames[0], frame("TIT2", [0, 0], "\x03Nouveau Été".as_bytes()));
        assert_eq!(frames[1..], v24_frames());
        assert_eq!(audio, AUDIO);
    }

    #[test]
    fn unsynchronised_v24_tag_with_extended_header_and_footer_keeps_every_other_frame() {
        let kept: Vec<Frame> = v24_frames()
            .into_iter()
            .take(5)
            .map(|(id, flags, data)| (id, [flags[0], 0x02], unsynchronise(&data)))
            .collect();
        let mut body = b"\x00\x00\x00\x0c\x01\x20\x05\x01\x02\x03\x04\x05".to_vec();
        for (id, flags, data) in &kept {
            body.extend(frame24(id, *flags, data));
        }
        let mut original = tag(4, 0xd0, &body);
        let footer = cat(&[b"3DI", &original[3..10]]);
        original.extend(footer);

        let written = rewrite_title("v24_unsync", &with_audio(original));
        let (major, flags, frames, audio) = read_back(&written);
        assert_eq!((major, flags), (4, 0x80));
        assert_eq!(frames[0], frame("TIT2", [0, 0x02], "\x03Nouveau Été".as_bytes()));
        assert_eq!(frames[1..], kept);
        assert_eq!(audio, AUDIO);
    }

    #[test]
    fn v24_tag_written_with_plain_sizes_is_repaired() {
        // Old iTunes versions wrote plain big-endian frame sizes in v2.4 tags.
        let mut body = Vec::new();
        for (id, flags, data) in v24_frames().into_iter().rev() {
            body.extend(frame23(&id, flags, &data));
        }
        let written = rewrite_title("v24_plain", &with_audio(tag(4, 0, &body)));
        let mut frames = read_back(&written).2.split_off(1);
        frames.reverse();
        assert_eq!(frames, v24_frames());
    }

    fn v22_body() -> Vec<u8> {
        cat(&[
            &frame22("TT2", b"\x00Old"),
            &frame22("TP1", b"\x01\xff\xfeA\x00\xef\x00r\x00"),
            &frame22("PIC", &cat(&[b"\x00PNG\x03Cover\x00", PICTURE])),
            &frame22("PIC", &cat(&[b"\x01JPG\x04\xff\xfe\xc9\x00\x00\x00", PICTURE])),
            &frame22("COM", b"\x00engiTunNORM\x00 0001"),
            &frame22("TXX", b"\x00MOOD\x00Calm"),
            &frame22("ULT", b"\x00eng\x00Lyrics"),
            &frame22("TYE", b"\x002001"),
            &frame22("TCP", b"\x001"),
            &frame22("TCO", b""),
            &[0; 20],
        ])
    }

    fn assert_v22_converted(written: &[u8]) {
        let (major, flags, frames, audio) = read_back(written);
        assert_eq!((major, flags), (3, 0));
        assert_eq!(frames[0].0, "TIT2");
        let expected = vec![
            frame("TPE1", [0, 0], b"\x01\xff\xfeA\x00\xef\x00r\x00"),
            frame("APIC", [0, 0], &cat(&[b"\x00image/png\x00\x03Cover\x00", PICTURE])),
            frame("APIC", [0, 0], &cat(&[b"\x01image/jpeg\x00\x04\xff\xfe\xc9\x00\x00\x00", PICTURE])),
            frame("COMM", [0, 0], b"\x00engiTunNORM\x00 0001"),
            frame("TXXX", [0, 0], b"\x00MOOD\x00Calm"),
            frame("USLT", [0, 0], b"\x00eng\x00Lyrics"),
            frame("TYER", [0, 0], b"\x002001"),
            frame("TCMP", [0, 0], b"\x001"),
            frame("TCON", [0, 0], b""),
        ];
        assert_eq!(frames[1..], expected);
        assert_eq!(audio, AUDIO);
    }

    #[test]
    fn v22_tag_is_converted_to_v23_with_cover_comment_and_custom_text() {
        assert_v22_converted(&rewrite_title("v22", &with_audio(tag(2, 0, &v22_body()))));
    }

    #[test]
    fn unsynchronised_v22_tag_is_converted_to_v23() {
        let body = unsynchronise(&v22_body());
        assert_v22_converted(&rewrite_title("v22_unsync", &with_audio(tag(2, 0x80, &body))));
    }

    #[test]
    fn refuses_tags_that_cannot_be_rewritten_without_loss() {
        let text = frame23("TPE1", [0, 0], b"\x00Air");
        let ok22 = frame22("TP1", b"\x00Air");
        let refuse = |tag: Vec<u8>, reason: &str| assert_refused(&with_audio(tag), reason);

        // Header.
        refuse(tag(5, 0, &text), "unsupported version 2.5");
        refuse(tag(3, 0x10, &text), "unknown header flags");
        refuse(tag(2, 0x40, &ok22), "compressed ID3v2.2");
        let mut bad_size = tag(3, 0, &text);
        bad_size[9] |= 0x80;
        refuse(bad_size, "tag size is invalid");
        let mut huge = tag(3, 0, &text);
        huge[6..10].copy_from_slice(&[0x7f; 4]);
        refuse(huge, "larger than the 32 MB limit");
        let mut overlong = tag(3, 0, &text);
        overlong[8] = 0x7f;
        refuse(overlong, "longer than the file");
        assert_refused(b"ID3\x03\x00", "header is truncated");
        refuse(tag(4, 0x10, &frame24("TPE1", [0, 0], b"\x00Air")), "footer is missing");

        // Extended header and unsynchronisation.
        refuse(tag(3, 0x40, &text), "extended header is invalid");
        refuse(tag(4, 0x40, b"\x00\x00\x00\x03\x01\x00"), "extended header is invalid");
        refuse(tag(4, 0x40, b"\x00\x00"), "extended header is invalid");
        refuse(tag(3, 0x80, &frame23("PRIV", [0, 0], b"\xff\xfb")), "unsynchronisation is invalid");

        // Frames. Every one of these used to drop the frames that follow, or itself.
        refuse(tag(3, 0, &cat(&[&frame23("tp-1", [0, 0], b"\x00A"), &text])), "unreadable field");
        refuse(tag(3, 0, &cat(&[&text, &[0; 12], &text])), "unreadable field");
        refuse(tag(3, 0, &cat(&[&text, b"TPE2"])), "unreadable field");
        refuse(tag(3, 0, b"APIC\xff\xff\xff\xff\x00\x00\x00abc"), "field APIC is longer than the tag");
        refuse(tag(4, 0, b"APIC\x7f\x7f\x7f\x7f\x00\x00\x00abc"), "field APIC is longer than the tag");
        refuse(tag(4, 0, b"APIC\xff\xff\xff\xff\x00\x00\x00abc"), "field APIC has an invalid size");

        // ID3v2.2 frames without a faithful ID3v2.3 form.
        for (id, data, reason) in [
            ("CRM", &b"owner\x00\x00x"[..], "field CRM has no ID3v2.3 equivalent"),
            ("LNK", b"TT2url\x00", "field LNK has no ID3v2.3 equivalent"),
            ("TZZ", b"\x00x", "field TZZ has no ID3v2.3 equivalent"),
            ("COM", b"\x03eng\x00x", "field COM uses an unknown text encoding"),
            ("PIC", b"\x00XYZ\x03\x00data", "field PIC uses an unknown image format"),
            ("PIC", b"\x00PN", "field PIC is truncated"),
            ("PIC", b"\xff\xff\xff\xff\xff", "field PIC uses an unknown text encoding"),
        ] {
            refuse(tag(2, 0, &cat(&[&ok22, &frame22(id, data)])), reason);
        }
        refuse(tag(2, 0, b"PIC\xff\xff\xff\x00abc"), "field PIC is longer than the tag");
    }

    #[test]
    fn damaged_tags_never_panic_or_lose_audio() {
        let v23: Vec<u8> = v23_frames().iter().flat_map(|f| frame23(&f.0, f.1, &f.2)).collect();
        let v24: Vec<u8> = v24_frames().iter().flat_map(|f| frame24(&f.0, f.1, &f.2)).collect();
        let samples = [
            with_audio(tag(2, 0, &v22_body())),
            with_audio(tag(3, 0, &v23)),
            with_audio(tag(3, 0x80, &unsynchronise(&v23))),
            with_audio(tag(4, 0, &v24)),
        ];
        // Deterministic xorshift generator: failures are reproducible.
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut random = move |bound: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % bound as u64) as usize
        };
        let (mut accepted, mut refused) = (0, 0);
        for round in 0..20_000 {
            let mut bytes = samples[round % samples.len()].clone();
            for _ in 0..=random(4) {
                let at = random(bytes.len().min(120));
                bytes[at] = random(256) as u8;
            }
            if random(4) == 0 {
                bytes.truncate(random(bytes.len()));
            }
            match apply_id3v2_patch_to_bytes(&bytes, &new_title()) {
                Ok((written, _)) => {
                    accepted += 1;
                    assert!(written.len() <= bytes.len() + 1024);
                    let audio = read_back(&written).3;
                    assert!(bytes.ends_with(&audio));
                    // Rewriting the result only replaces the title we have just written.
                    assert_eq!(apply_id3v2_patch_to_bytes(&written, &new_title()).unwrap().0, written);
                }
                Err(_) => refused += 1,
            }
        }
        assert!(accepted > 1000 && refused > 1000, "{accepted} accepted, {refused} refused");
    }

    #[test]
    fn concurrent_writes_to_one_file_do_not_corrupt_it_or_lose_an_edit() {
        let dir = temp_dir("concurrent");
        let mp3 = dir.join("track.mp3");
        let body = cat(&[&frame23("TXXX", [0, 0], b"\x00MOOD\x00Calm"), &[0; 200_000]]);
        for _ in 0..20 {
            fs::write(&mp3, with_audio(tag(3, 0, &body))).unwrap();
            std::thread::scope(|scope| {
                for field in 0..3 {
                    let mp3 = &mp3;
                    scope.spawn(move || {
                        let mut patch = AudioTagPatch::default();
                        *[&mut patch.title, &mut patch.artist, &mut patch.album][field] =
                            Some(format!("value {field}"));
                        write_mp3_id3v2_tags(mp3, &patch).unwrap();
                    });
                }
            });
            let written = fs::read(&mp3).unwrap();
            let decoded = decode_id3v2_tags(&written);
            assert_eq!(decoded.title.as_deref(), Some("value 0"));
            assert_eq!(decoded.artist.as_deref(), Some("value 1"));
            assert_eq!(decoded.album.as_deref(), Some("value 2"));
            assert_eq!(read_back(&written).3, AUDIO);
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
