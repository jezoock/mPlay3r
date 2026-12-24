//! The audio files the user has chosen, kept between two starts.
//!
//! The page asks for its files by path, and any code in the page can ask. The answer depends on this list, which only grows
//! with what the user picks in a native window. The page can neither read nor write it.

use crate::streaming::is_supported_audio;
use crate::{path_for_js, strip_verbatim_prefixes};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const FILE_NAME: &str = "authorized-paths.json";
const STATE_FILE_NAME: &str = "state.json";
/// Added to a state saved by the page when it has paths the user never chose: it authorizes nothing.
const STATE_MARK: &str = "unverifiedPaths";

#[derive(Serialize, Deserialize, Default)]
struct GrantsFile {
    paths: HashSet<String>,
}

/// The part of a saved state which matters here. Unknown fields are not even decoded.
#[derive(Deserialize)]
struct SavedState {
    #[serde(rename = "unverifiedPaths")]
    mark: Option<serde::de::IgnoredAny>,
    #[serde(rename = "savedTracks", default)]
    tracks: Vec<SavedTrack>,
}

#[derive(Deserialize)]
struct SavedTrack {
    #[serde(rename = "filePath")]
    file_path: Option<String>,
}

/// The audio files of a state, or nothing if it is marked, or cannot be read.
fn paths_of_state(json: &str) -> Option<Vec<String>> {
    // An array would be read as well, and cannot be marked.
    if !json.trim_start().starts_with('{') {
        return None;
    }
    let state: SavedState = serde_json::from_str(json).ok()?;
    let paths = state.tracks.into_iter().filter_map(|track| track.file_path);
    state.mark.is_none().then(|| {
        paths
            .map(|path| strip_verbatim_prefixes(&path))
            .filter(|path| is_supported_audio(Path::new(path)))
            .collect()
    })
}

struct Grants {
    /// As given to the page: without the `\\?\` prefix of Windows.
    paths: HashSet<String>,
    /// Something is not on the disk yet.
    unsaved: bool,
}

pub struct AudioGrants {
    data_dir: PathBuf,
    grants: Mutex<Grants>,
}

impl AudioGrants {
    /// Reads the list. Must be called before the page can save anything.
    ///
    /// The saved playlist is read too. Earlier versions had no list, and accepted any path: what they saved is the only
    /// trace of what was chosen. It also replaces a list which was lost or could not be written. The paths the page may have
    /// forged since are not taken: see [`Self::state_to_save`]. A file which is missing for now keeps its place.
    pub fn open(data_dir: &Path) -> Self {
        let saved = read_grants(&data_dir.join(FILE_NAME));
        let list = Self {
            data_dir: data_dir.to_path_buf(),
            grants: Mutex::new(Grants {
                unsaved: saved.is_none(),
                paths: saved.unwrap_or_default(),
            }),
        };
        let played = crate::portable::read_state_file(data_dir).and_then(|json| paths_of_state(&json));
        list.add(played.unwrap_or_default());
        list
    }

    pub fn contains(&self, path: &str) -> bool {
        self.grants
            .lock()
            .map(|grants| grants.paths.contains(path))
            .unwrap_or(false)
    }

    pub fn any(&self, matches: impl Fn(&str) -> bool) -> bool {
        self.grants
            .lock()
            .is_ok_and(|grants| grants.paths.iter().any(|path| matches(path)))
    }

    /// Adds what the user chose, then writes the list once. A failure is not reported: the files work until the application
    /// closes, the next addition tries again, and the next start finds the files of the playlist in the saved state.
    pub fn add(&self, paths: impl IntoIterator<Item = String>) {
        let Ok(mut grants) = self.grants.lock() else {
            return;
        };
        for path in paths {
            grants.unsaved |= grants.paths.insert(path);
        }
        if grants.unsaved {
            let target = self.data_dir.join(FILE_NAME);
            // Another window of the application may have added some.
            let mut paths = read_grants(&target).unwrap_or_default();
            paths.extend(grants.paths.iter().cloned());
            grants.unsaved = write_grants(&target, &GrantsFile { paths }).is_err();
        }
    }

    /// The state to write for the page. The page may put any path in it, and the next start will read it: it is marked if the
    /// user did not choose every one of its files.
    pub fn state_to_save(&self, json: String) -> String {
        match paths_of_state(&json) {
            Some(paths) if paths.iter().all(|path| self.contains(path)) => json,
            _ => mark_state(json),
        }
    }

    /// Whether writing there would let the page forge the list.
    pub fn is_own_file(&self, dest: &Path) -> bool {
        let is_own_name = dest
            .file_name()
            .map(|name| name.to_string_lossy())
            .is_some_and(|name| [FILE_NAME, STATE_FILE_NAME].iter().any(|own| name.eq_ignore_ascii_case(own)));
        let folder = |path: &Path| fs::canonicalize(path).ok();
        let same_folder = dest.parent().and_then(folder) == folder(&self.data_dir);
        // An existing link may have any name.
        let leads_to_own = fs::canonicalize(dest).is_ok_and(|real| {
            [FILE_NAME, STATE_FILE_NAME]
                .iter()
                .any(|own| folder(&self.data_dir.join(own)).as_ref() == Some(&real))
        });
        (is_own_name && same_folder) || leads_to_own
    }
}

fn read_grants(file: &Path) -> Option<HashSet<String>> {
    let grants: GrantsFile = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    Some(grants.paths)
}

/// In one step, like the saved state: an interruption leaves the old list or the new one.
fn write_grants(target: &Path, grants: &GrantsFile) -> io::Result<()> {
    if let Some(dir) = target.parent() {
        fs::create_dir_all(dir)?;
    }
    let temp = target.with_extension(format!("{}.tmp", std::process::id()));
    let json = serde_json::to_vec(grants)?;
    let result = File::create(&temp)
        .and_then(|mut file| {
            file.write_all(&json)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temp, target));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Adds the mark in the text itself, as the page wrote it. With a second one, written by the page, the state cannot be read
/// by [`paths_of_state`] any more.
fn mark_state(json: String) -> String {
    let Some(fields) = json.trim_start().strip_prefix('{') else {
        // Not an object: there is no path to read in it either.
        return json;
    };
    let separator = if fields.trim_start().starts_with('}') { "" } else { "," };
    format!("{{\"{STATE_MARK}\":true{separator}{fields}")
}

/// The files a playlist cites, as the page computes them (`playlist-io.ts`, `toNativePath` and `locatePlaylistTracks` of
/// `desktop-tracks.ts`): both are tested with `tests/fixtures/playlist-paths.json`.
pub fn playlist_paths(name: &str, content: &str, dir: &str) -> Vec<String> {
    let lines = content.split(['\r', '\n']).map(js_trim).filter(|line| !line.is_empty());
    let entries: Vec<&str> = if is_pls(name, content) {
        lines.filter_map(pls_file).collect()
    } else {
        lines.filter(|line| !line.starts_with('#')).collect()
    };
    entries
        .into_iter()
        .filter_map(|entry| entry_path(entry, dir))
        .filter(|path| is_supported_audio(Path::new(path)))
        .collect()
}

fn is_pls(name: &str, content: &str) -> bool {
    Path::new(name)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pls"))
        || content
            .split(['\r', '\n', '\u{2028}', '\u{2029}'])
            .any(|line| starts_with_ignore_case(js_trim(line), "[playlist]"))
}

/// The value of a `File1=` line.
fn pls_file(line: &str) -> Option<&str> {
    if line.starts_with([';', '#', '[']) {
        return None;
    }
    let (key, value) = line.split_once('=')?;
    let key = js_trim(key);
    let number = starts_with_ignore_case(key, "file").then(|| &key[4..])?;
    let is_number = !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit());
    let value = js_trim(value);
    (is_number && !value.is_empty()).then_some(value)
}

fn entry_path(entry: &str, dir: &str) -> Option<String> {
    if starts_with_ignore_case(entry, "file:") {
        return file_url_path(entry);
    }
    if is_absolute(entry) || (!is_url(entry) && !dir.is_empty()) {
        return Some(if dir.is_empty() { entry.to_string() } else { native_path(entry, dir) });
    }
    None
}

/// Same as `isNativeFilePath`.
fn is_absolute(entry: &str) -> bool {
    entry.starts_with('/')
        || entry.starts_with(r"\\")
        || (has_drive(entry) && matches!(entry.as_bytes().get(2), Some(b'/' | b'\\')))
}

fn has_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic())
}

/// Same as `URL_ENTRY`.
fn is_url(entry: &str) -> bool {
    let Some((scheme, rest)) = entry.split_once(':') else {
        return false;
    };
    let known = ["http", "https", "blob", "data", "file", "mplay3r"];
    known.iter().any(|name| name.eq_ignore_ascii_case(scheme))
        || (rest.starts_with("//")
            && scheme.len() > 1
            && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b)))
}

/// Same as `toNativePath`.
fn native_path(entry: &str, dir: &str) -> String {
    let root = windows_root(dir);
    if root.is_none() && (entry.starts_with('/') || entry.starts_with(r"\\") || has_drive(entry)) {
        return entry.to_string();
    }
    let (from, separator) = if root.is_some() { ('/', "\\") } else { ('\\', "/") };
    let replaced = entry.replace(from, separator);
    let mut path = replaced.as_str();
    while let Some(rest) = path.strip_prefix('.').filter(|rest| rest.starts_with(['/', '\\'])) {
        path = rest.trim_start_matches(['/', '\\']);
    }
    let is_complete = match root {
        Some(_) => has_drive(path) || path.starts_with(r"\\"),
        None => path.starts_with('/'),
    };
    if is_complete {
        return path.to_string();
    }
    if path.starts_with('\\') {
        return format!("{}{path}", root.unwrap_or_default());
    }
    if dir.ends_with(['/', '\\']) {
        format!("{dir}{path}")
    } else {
        format!("{dir}{separator}{path}")
    }
}

/// The drive or the share of a Windows folder.
fn windows_root(dir: &str) -> Option<&str> {
    if has_drive(dir) {
        return Some(&dir[..2]);
    }
    let (server, rest) = dir.strip_prefix(r"\\")?.split_once('\\')?;
    let share = rest.split('\\').next()?;
    (!server.is_empty() && !share.is_empty()).then(|| &dir[..2 + server.len() + 1 + share.len()])
}

/// `file:///music/a%20b.mp3`, `file:///C:/a.mp3` or `file://nas/music/a.mp3`. The page does not open these entries yet.
fn file_url_path(url: &str) -> Option<String> {
    let rest = url.get(5..)?.strip_prefix("//")?;
    let (host, path) = rest.split_at(rest.find('/')?);
    let path = percent_decode_str(path).decode_utf8().ok()?;
    let local = host.is_empty() || host.eq_ignore_ascii_case("localhost");
    Some(if local && has_drive(&path[1..]) {
        path[1..].replace('/', "\\")
    } else if local {
        path.into_owned()
    } else {
        format!(r"\\{host}{}", path.replace('/', "\\"))
    })
}

fn starts_with_ignore_case(text: &str, prefix: &str) -> bool {
    text.get(..prefix.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
}

/// Same as `trim()` in JavaScript, which removes byte order marks but not U+0085.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// The two names a chosen file may be asked by: the one given, and the one it really has, given to the page.
pub fn names_of(path: String) -> impl Iterator<Item = String> {
    let real = fs::canonicalize(&path).ok().map(|real| path_for_js(&real));
    [Some(path), real].into_iter().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use crate::confirm::Answer;
    use crate::confirm::Confirmations;
    use crate::portable::{read_state_file, write_state_file};
    use crate::{open_granted_files, open_playlist, AllowedPaths};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("mplay3r_grants_{prefix}_{nanos}"));
            fs::create_dir_all(dir.join("data")).unwrap();
            fs::create_dir_all(dir.join("music")).unwrap();
            Self(fs::canonicalize(dir).unwrap())
        }

        fn data(&self) -> PathBuf {
            self.0.join("data")
        }

        fn audio(&self, name: &str) -> PathBuf {
            let file = self.0.join("music").join(name);
            fs::write(&file, b"audio").unwrap();
            file
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn js(path: &Path) -> String {
        path_for_js(path)
    }

    fn state_of(paths: &[&Path]) -> String {
        let tracks: Vec<_> = paths
            .iter()
            .map(|path| serde_json::json!({ "title": "x", "src": "blob:1", "filePath": js(path) }))
            .collect();
        serde_json::json!({ "volume": 0.5, "savedTracks": tracks }).to_string()
    }

    /// What the page gets back for these paths.
    fn asked(grants: &AudioGrants, paths: &[&Path]) -> Vec<String> {
        let allowlist = AllowedPaths(Mutex::new(HashSet::new()));
        open_granted_files(paths.iter().map(|path| js(path)).collect(), &allowlist, grants)
            .into_iter()
            .map(|file| file.path)
            .collect()
    }

    /// The page saves its state, as `save_persisted_state` does.
    fn save_state(grants: &AudioGrants, dir: &TempDir, json: String) {
        write_state_file(&dir.data(), &grants.state_to_save(json)).unwrap();
    }

    #[test]
    fn a_path_the_user_never_chose_is_refused() {
        let dir = TempDir::new("unknown");
        let (chosen, other) = (dir.audio("chosen.mp3"), dir.audio("other.mp3"));
        let grants = AudioGrants::open(&dir.data());
        assert!(asked(&grants, &[&chosen, &other]).is_empty());

        grants.add([js(&chosen)]);
        assert_eq!(asked(&grants, &[&other, &chosen]), [js(&chosen)]);
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&other, &chosen]), [js(&chosen)]);
    }

    #[test]
    fn the_playlist_saved_by_an_earlier_version_is_still_readable_at_every_start() {
        let dir = TempDir::new("migration");
        let (here, unplugged) = (dir.audio("here.mp3"), dir.0.join("disk").join("song.flac"));
        write_state_file(&dir.data(), &state_of(&[&here, &unplugged])).unwrap();

        for _ in 0..3 {
            let grants = AudioGrants::open(&dir.data());
            assert_eq!(asked(&grants, &[&here, &unplugged]), [js(&here)]);
            save_state(&grants, &dir, state_of(&[&here]));
        }

        // The disk is back, long after the page has forgotten its file.
        fs::create_dir_all(dir.0.join("disk")).unwrap();
        fs::write(&unplugged, b"audio").unwrap();
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&unplugged]), [js(&unplugged)]);
    }

    #[test]
    fn the_state_saved_by_the_page_authorizes_nothing() {
        let dir = TempDir::new("forged");
        let (mine, secret) = (dir.audio("mine.mp3"), dir.audio("secret.mp3"));
        write_state_file(&dir.data(), &state_of(&[&mine])).unwrap();
        let grants = AudioGrants::open(&dir.data());

        let forged = state_of(&[&mine, &secret]);
        let own_mark = forged.replacen('{', &format!("{{\"{STATE_MARK}\":null,"), 1);
        let array = serde_json::json!([null, [[js(&secret)]]]).to_string();
        for state in [forged.clone(), format!("  {forged}"), own_mark, array] {
            save_state(&grants, &dir, state);
            assert!(asked(&AudioGrants::open(&dir.data()), &[&secret]).is_empty());
        }
        fs::remove_file(dir.data().join(FILE_NAME)).unwrap();
        assert!(asked(&AudioGrants::open(&dir.data()), &[&secret]).is_empty(), "even without a list");
        // The page reads back what it saved.
        save_state(&grants, &dir, forged);
        let state: serde_json::Value = serde_json::from_str(&read_state_file(&dir.data()).unwrap()).unwrap();
        assert_eq!((&state["volume"], state["savedTracks"].as_array().unwrap().len()), (&serde_json::json!(0.5), 2));
        assert_eq!(serde_json::from_str::<serde_json::Value>(&mark_state("{ }".to_string())).unwrap()[STATE_MARK], true);
        assert_eq!(mark_state("null".to_string()), "null");
    }

    #[test]
    fn a_state_saved_by_an_earlier_version_in_between_is_taken_too() {
        let dir = TempDir::new("downgrade");
        let (first, second) = (dir.audio("first.mp3"), dir.audio("second.mp3"));
        AudioGrants::open(&dir.data()).add([js(&first)]);
        write_state_file(&dir.data(), &state_of(&[&second])).unwrap();
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&first, &second]), [js(&first), js(&second)]);
    }

    #[test]
    fn an_unreadable_list_does_not_empty_the_playlist() {
        let dir = TempDir::new("corrupt");
        let song = dir.audio("song.mp3");
        let grants = AudioGrants::open(&dir.data());
        grants.add([js(&song)]);
        save_state(&grants, &dir, state_of(&[&song]));

        for content in ["", "{\"paths\":[\"/mus", "[]", "\0"] {
            fs::write(dir.data().join(FILE_NAME), content).unwrap();
            assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&song]), [js(&song)], "{content:?}");
            assert!(read_grants(&dir.data().join(FILE_NAME)).is_some_and(|paths| paths.contains(&js(&song))));
        }
    }

    #[test]
    fn a_list_which_cannot_be_written_does_not_empty_the_playlist() {
        let dir = TempDir::new("unwritable");
        let (song, secret) = (dir.audio("song.mp3"), dir.audio("secret.mp3"));
        // A folder in place of the file cannot be replaced, whoever runs the test.
        fs::create_dir_all(dir.data().join(FILE_NAME).join("x")).unwrap();
        let grants = AudioGrants::open(&dir.data());
        grants.add([js(&song)]);
        assert_eq!(asked(&grants, &[&song]), [js(&song)]);

        save_state(&grants, &dir, state_of(&[&song]));
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&song]), [js(&song)]);
        assert_eq!(fs::read_dir(dir.data()).unwrap().count(), 2, "temporary file left behind");

        // A path the user did not choose is not accepted that way.
        save_state(&grants, &dir, state_of(&[&song, &secret]));
        assert!(asked(&AudioGrants::open(&dir.data()), &[&secret]).is_empty());
    }

    #[test]
    fn two_windows_of_the_application_do_not_erase_the_files_of_each_other() {
        let dir = TempDir::new("two");
        let (one, two) = (dir.audio("one.mp3"), dir.audio("two.mp3"));
        let (first, second) = (AudioGrants::open(&dir.data()), AudioGrants::open(&dir.data()));
        first.add([js(&one)]);
        second.add([js(&two)]);
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&one, &two]).len(), 2);
    }

    #[test]
    fn old_windows_states_are_read_without_their_prefix() {
        let dir = TempDir::new("verbatim");
        let state = serde_json::json!({ "savedTracks": [
            { "filePath": r"\\?\C:\Music\a.mp3" }, { "filePath": r"\\?\UNC\nas\music\b.mp3" }, { "src": "https://x/c.mp3" }, { "filePath": null }
        ] });
        // A title cut in the middle of an emoji, as JavaScript can write it.
        let json = state.to_string().replacen('{', r#"{"title":"\ud83c","#, 1);
        write_state_file(&dir.data(), &json).unwrap();
        let grants = AudioGrants::open(&dir.data());
        assert!(grants.contains(r"C:\Music\a.mp3") && grants.contains(r"\\nas\music\b.mp3"));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_authorized_under_both_names_and_stays_so() {
        let dir = TempDir::new("link");
        let (real, link) = (dir.audio("real.mp3"), dir.0.join("music").join("link.mp3"));
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_state_file(&dir.data(), &state_of(&[&link])).unwrap();
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&link]), [js(&real)]);
        // The page now knows the real path.
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&real]), [js(&real)]);
        assert_eq!(asked(&AudioGrants::open(&dir.data()), &[&link]), [js(&real)]);
    }

    #[test]
    fn a_chosen_playlist_authorizes_the_files_it_cites_only() {
        let dir = TempDir::new("playlist");
        let (cited, other) = (dir.audio("a b.mp3"), dir.audio("other.mp3"));
        let list = dir.0.join("music").join("list.pls");
        fs::write(&list, "[playlist]\nFile1=../music/a b.mp3\n").unwrap();
        let grants = AudioGrants::open(&dir.data());
        let playlist = open_playlist(&list, &grants, &Confirmations::default(), &|_| unreachable!()).unwrap();
        let given = PathBuf::from(native_path("../music/a b.mp3", &playlist.dir));
        assert_eq!(asked(&grants, &[&given, &cited, &other]), [js(&cited), js(&cited)]);
    }

    #[cfg(windows)]
    #[test]
    fn a_playlist_contacts_another_computer_only_with_the_agreement_of_the_user() {
        let dir = TempDir::new("servers");
        let local = dir.audio("a.mp3");
        let list = dir.0.join("music").join("list.m3u");
        fs::write(&list, "\\\\nas.invalid\\m\\1.mp3\n//NAS.invalid/m/2.mp3\n\\\\.\\UNC\\hidden.invalid\\m\\3.mp3\na.mp3\n").unwrap();
        let grants = AudioGrants::open(&dir.data());
        let questions = std::cell::RefCell::new(Vec::new());
        let open = |answer: Answer| {
            questions.borrow_mut().clear();
            let ask = |question: crate::confirm::Question| {
                questions.borrow_mut().push(question.text);
                answer
            };
            open_playlist(&list, &grants, &Confirmations::default(), &ask).unwrap();
        };
        let remote = r"\\nas.invalid\m\1.mp3";

        open(Answer::Refuse);
        assert_eq!(questions.borrow().len(), 1);
        assert!(questions.borrow()[0].contains("\n\nnas.invalid\n\n"), "{:?}", questions.borrow());
        assert!(!grants.contains(remote));
        assert_eq!(asked(&grants, &[&local]), [js(&local)]);

        open(Answer::Accept);
        assert_eq!(questions.borrow().len(), 1);
        assert!(grants.contains(remote) && !grants.any(|path| path.contains("hidden")));

        // The user has chosen a file there.
        open(Answer::Refuse);
        assert_eq!(questions.borrow().len(), 0);
        assert!(grants.contains(remote));
    }

    #[test]
    fn the_cited_files_are_those_the_page_asks_for() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/playlist-paths.json")).unwrap();
        for case in cases["cases"].as_array().unwrap() {
            let text = |key: &str| case[key].as_str().unwrap();
            let list = |key: &str| -> Vec<&str> {
                case[key].as_array().into_iter().flatten().map(|path| path.as_str().unwrap()).collect()
            };
            let granted = playlist_paths(text("file"), text("content"), text("dir"));
            assert_eq!(granted, [list("asked"), list("alsoGranted")].concat(), "{}", text("name"));
        }
    }

    #[test]
    fn the_page_cannot_have_its_own_lists_overwritten() {
        let dir = TempDir::new("own");
        let grants = AudioGrants::open(&dir.data());
        for name in [FILE_NAME, STATE_FILE_NAME, "State.JSON"] {
            assert!(grants.is_own_file(&dir.data().join(name)), "{name}");
            assert!(!grants.is_own_file(&dir.0.join("music").join(name)), "{name}");
        }
        assert!(!grants.is_own_file(&dir.data().join("list.m3u8")));
        #[cfg(unix)]
        {
            let link = dir.0.join("music").join("list.m3u8");
            std::os::unix::fs::symlink(dir.data().join(FILE_NAME), &link).unwrap();
            assert!(grants.is_own_file(&link));
        }
    }
}
