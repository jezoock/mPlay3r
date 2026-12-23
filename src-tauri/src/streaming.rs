use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

pub const SUPPORTED_AUDIO_EXTS: &[&str] = &["mp3", "flac", "wav", "ogg", "oga", "opus", "m4a", "aac", "webm"];

/// Maximum bytes read per open-ended HTTP Range chunk (512 KB) to keep RAM flat on huge FLAC files.
pub const MAX_RANGE_CHUNK_BYTES: u64 = 512 * 1024;

/// Maximum bytes served for an explicit closed Range request (4 MB) to guard against excessive allocations.
pub const MAX_EXPLICIT_RANGE_BYTES: u64 = 4 * 1024 * 1024;

pub fn is_supported_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| SUPPORTED_AUDIO_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn mime_for_audio(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp3") => "audio/mpeg",
        Some("flac") => "audio/flac",
        Some("wav") => "audio/wav",
        Some("ogg") | Some("oga") => "audio/ogg",
        Some("opus") => "audio/opus",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("webm") => "audio/webm",
        _ => "application/octet-stream",
    }
}

/// Parses a single HTTP `Range: bytes=start-end` header into inclusive `(start, end)` bounds.
///
/// Shortens long ranges, for answers that are built in memory.
pub fn parse_byte_range(header: &str, total_len: u64) -> Option<(u64, u64)> {
    parse_capped_byte_range(header, total_len, MAX_RANGE_CHUNK_BYTES, MAX_EXPLICIT_RANGE_BYTES)
}

/// Same as [`parse_byte_range`] without shortening anything, for servers that send files block by block.
///
/// WebKitGTK does not always ask for the rest of a shortened range: tracks then end early or cannot seek.
pub fn parse_full_byte_range(header: &str, total_len: u64) -> Option<(u64, u64)> {
    parse_capped_byte_range(header, total_len, u64::MAX, u64::MAX)
}

fn parse_capped_byte_range(
    header: &str,
    total_len: u64,
    max_open_len: u64,
    max_explicit_len: u64,
) -> Option<(u64, u64)> {
    if total_len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first_range = spec.split(',').next()?.trim();
    let (start_str, end_str) = first_range.split_once('-')?;

    if start_str.is_empty() {
        // Suffix range: bytes=-500
        let suffix: u64 = end_str.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let capped = suffix.min(max_explicit_len);
        let start = total_len.saturating_sub(capped);
        return Some((start, total_len - 1));
    }

    let start: u64 = start_str.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let requested_end = if end_str.is_empty() {
        start
            .saturating_add(max_open_len - 1)
            .min(total_len - 1)
    } else {
        let parsed_end = end_str.parse::<u64>().ok()?;
        if parsed_end < start {
            return None;
        }
        parsed_end
            .min(start.saturating_add(max_explicit_len - 1))
            .min(total_len - 1)
    };
    Some((start, requested_end))
}

/// Reads an exact inclusive byte slice `[start..=end]` from disk without loading the full file into memory.
pub fn read_file_chunk(path: &Path, start: u64, end: u64) -> Result<Vec<u8>, std::io::Error> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(start))?;
    let len = (end - start + 1) as usize;
    let mut buf = vec![0u8; len];
    file.read_exact(&mut buf)?;
    Ok(buf)
}

/// Recursively discovers supported audio files in deterministic sorted order.
///
/// Symbolic links are followed, but each real folder is visited only once, so link loops terminate.
pub fn scan_folder_recursive(dir: &Path, out: &mut Vec<PathBuf>) {
    scan_unvisited_folder(dir, &mut HashSet::new(), out);
}

fn scan_unvisited_folder(dir: &Path, visited: &mut HashSet<PathBuf>, out: &mut Vec<PathBuf>) {
    let Ok(canonical) = fs::canonicalize(dir) else {
        return;
    };
    if !visited.insert(canonical) {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .collect();
    children.sort();
    for path in children {
        if path.is_dir() {
            scan_unvisited_folder(&path, visited, out);
        } else if is_supported_audio(&path) {
            out.push(path);
        }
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
        let dir = std::env::temp_dir().join(format!("mplay3r_stream_{prefix}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn detects_audio_extensions_and_mimes() {
        assert!(is_supported_audio(Path::new("track.FLAC")));
        assert!(is_supported_audio(Path::new("/music/song.opus")));
        assert!(is_supported_audio(Path::new("clip.m4a")));
        assert!(!is_supported_audio(Path::new("readme.md")));
        assert!(!is_supported_audio(Path::new("no_extension")));
        assert_eq!(mime_for_audio(Path::new("a.flac")), "audio/flac");
        assert_eq!(mime_for_audio(Path::new("a.mp3")), "audio/mpeg");
        assert_eq!(mime_for_audio(Path::new("a.ogg")), "audio/ogg");
        assert_eq!(mime_for_audio(Path::new("a.wav")), "audio/wav");
        assert_eq!(mime_for_audio(Path::new("a.m4a")), "audio/mp4");
        assert_eq!(mime_for_audio(Path::new("a.bin")), "application/octet-stream");
    }

    #[test]
    fn parses_open_closed_and_suffix_byte_ranges() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=100-", 1000), Some((100, 999)));
        assert_eq!(
            parse_byte_range("bytes=0-", 2_000_000),
            Some((0, MAX_RANGE_CHUNK_BYTES - 1))
        );
        assert_eq!(
            parse_byte_range("bytes=0-99999999", 20_000_000),
            Some((0, MAX_EXPLICIT_RANGE_BYTES - 1))
        );
        assert_eq!(parse_byte_range("bytes=-200", 1000), Some((800, 999)));
        assert_eq!(parse_byte_range("bytes=-0", 1000), None);
        assert_eq!(parse_byte_range("bytes=1500-2000", 1000), None);
        assert_eq!(parse_byte_range("bytes=500-200", 1000), None);
        assert_eq!(parse_byte_range("bytes=0-10", 0), None);
        assert_eq!(parse_byte_range("items=0-10", 1000), None);
    }

    #[test]
    fn full_byte_ranges_are_never_shortened() {
        let total = 50_000_000;
        assert_eq!(parse_full_byte_range("bytes=0-", total), Some((0, total - 1)));
        assert_eq!(parse_full_byte_range("bytes=7-", total), Some((7, total - 1)));
        assert_eq!(parse_full_byte_range("bytes=7-49999999", total), Some((7, total - 1)));
        assert_eq!(parse_full_byte_range("bytes=-40000000", total), Some((10_000_000, total - 1)));
        assert_eq!(parse_full_byte_range("bytes=0-99", total), Some((0, 99)));
        assert_eq!(parse_full_byte_range("bytes=50000000-", total), None);
    }

    #[test]
    fn reads_exact_byte_chunks_from_disk() {
        let dir = temp_dir("chunk");
        let file_path = dir.join("sample.wav");
        fs::write(&file_path, b"0123456789abcdef").unwrap();

        let slice = read_file_chunk(&file_path, 4, 9).unwrap();
        assert_eq!(slice, b"456789");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scans_folders_recursively_sorted_and_filters_non_audio() {
        let root = temp_dir("scan");
        let sub = root.join("album");
        fs::create_dir_all(&sub).unwrap();
        fs::write(root.join("02-beta.mp3"), b"").unwrap();
        fs::write(root.join("notes.txt"), b"").unwrap();
        fs::write(sub.join("01-alpha.FLAC"), b"").unwrap();
        fs::write(sub.join("cover.jpg"), b"").unwrap();

        let mut found = Vec::new();
        scan_folder_recursive(&root, &mut found);

        let names: Vec<String> = found
            .iter()
            .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
            .collect();
        assert_eq!(names, vec!["02-beta.mp3", "01-alpha.FLAC"]);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    fn file_names(paths: &[PathBuf]) -> Vec<String> {
        paths
            .iter()
            .filter_map(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
            .collect()
    }

    #[cfg(unix)]
    #[test]
    fn scan_visits_a_symlink_loop_only_once() {
        let root = temp_dir("one_loop");
        fs::write(root.join("song.mp3"), b"").unwrap();
        std::os::unix::fs::symlink(&root, root.join("loop")).unwrap();

        let mut found = Vec::new();
        scan_folder_recursive(&root, &mut found);
        let _ = fs::remove_dir_all(&root);

        assert_eq!(file_names(&found), vec!["song.mp3"]);
    }

    #[cfg(unix)]
    #[test]
    fn scan_terminates_with_two_symlink_loops() {
        let root = temp_dir("two_loops");
        fs::write(root.join("song.mp3"), b"").unwrap();
        std::os::unix::fs::symlink(&root, root.join("loop-a")).unwrap();
        std::os::unix::fs::symlink(&root, root.join("loop-b")).unwrap();

        // Two loops grow exponentially when followed blindly, so the scan runs on its own thread.
        let (tx, rx) = std::sync::mpsc::channel();
        let scan_root = root.clone();
        std::thread::spawn(move || {
            let mut found = Vec::new();
            scan_folder_recursive(&scan_root, &mut found);
            let _ = tx.send(found);
        });
        let found = rx.recv_timeout(std::time::Duration::from_secs(8));
        let _ = fs::remove_dir_all(&root);

        assert_eq!(file_names(&found.expect("scan did not terminate")), vec!["song.mp3"]);
    }

    #[cfg(unix)]
    #[test]
    fn scan_follows_a_symlink_to_another_folder_in_sorted_order() {
        let root = temp_dir("link_root");
        let other = temp_dir("link_target");
        fs::write(other.join("linked.flac"), b"").unwrap();
        fs::write(root.join("a.mp3"), b"").unwrap();
        fs::write(root.join("z.mp3"), b"").unwrap();
        std::os::unix::fs::symlink(&other, root.join("m-link")).unwrap();

        let mut found = Vec::new();
        scan_folder_recursive(&root, &mut found);

        assert_eq!(
            found,
            vec![root.join("a.mp3"), root.join("m-link").join("linked.flac"), root.join("z.mp3")]
        );

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&other);
    }
}
