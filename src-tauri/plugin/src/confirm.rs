//! Questions asked in a native window before a sensitive command. Any code in the page can call the commands, but not
//! answer: the texts only show what is established here, and agreements last until the application closes.

use crate::path_for_js;
use crate::remote_paths::is_remote;
use crate::tags::AudioTagPatch;
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

/// Folders shown in one window. More of them are asked about in several.
const FOLDERS_PER_WINDOW: usize = 8;
/// After a refusal, no window opens for this long, then twice as long at each new refusal.
const FIRST_PAUSE: Duration = Duration::from_secs(10);
const LONGEST_PAUSE: Duration = Duration::from_secs(600);
/// An agreement given sooner was a key or a click meant for what was under the window, where Enter agrees.
const SHORTEST_READING: Duration = Duration::from_millis(700);

pub struct Question {
    pub title: &'static str,
    pub text: String,
    /// The button that agrees.
    pub accept: &'static str,
    /// The button that agrees to this question and to the next ones of its kind.
    pub accept_all: Option<&'static str>,
    pub refuse: &'static str,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Answer {
    Accept,
    AcceptAll,
    Refuse,
}

#[derive(Default)]
struct Agreements {
    /// Under the names shown to the user.
    folders: HashSet<PathBuf>,
    tagged_files: HashSet<PathBuf>,
    all_tagged_files: bool,
    refusals: u32,
    quiet_until: Option<Instant>,
}

/// What the user has agreed to. Holding the lock while a window is open keeps to one window at a time.
#[derive(Default)]
pub struct Confirmations {
    agreements: Mutex<Agreements>,
    waiting: AtomicBool,
}

impl Confirmations {
    /// Whether a window waits for an answer.
    pub fn is_waiting(&self) -> bool {
        self.waiting.load(Ordering::SeqCst)
    }

    fn ask(
        &self,
        agreements: &mut Agreements,
        refused: &str,
        question: Question,
        ask: &dyn Fn(Question) -> Answer,
    ) -> Result<Answer, String> {
        if let Some(left) = agreements
            .quiet_until
            .and_then(|until| until.checked_duration_since(Instant::now()))
        {
            let seconds = left.as_secs() + 1;
            return Err(format!("{refused} mPlay3r will not ask again for {seconds} s."));
        }
        self.waiting.store(true, Ordering::SeqCst);
        let answer = ask(question);
        self.waiting.store(false, Ordering::SeqCst);
        if answer == Answer::Refuse {
            let pause = FIRST_PAUSE.saturating_mul(1 << agreements.refusals.min(16));
            agreements.quiet_until = Some(Instant::now() + pause.min(LONGEST_PAUSE));
            agreements.refusals += 1;
            return Err(refused.to_string());
        }
        agreements.refusals = 0;
        Ok(answer)
    }

    /// Returns the real folders to share, once the user has agreed to every one of them.
    pub fn allow_shared_folders(
        &self,
        raw_folders: &[String],
        ask: &dyn Fn(Question) -> Answer,
    ) -> Result<Vec<String>, String> {
        let names = folder_names(raw_folders)?;
        let mut agreements = self.agreements.lock().map_err(|_| "Confirmation unavailable.".to_string())?;
        // Looking for a network folder already contacts its server: the question comes first.
        self.ask_to_share(&mut agreements, names.iter().filter(|name| is_remote(name)).map(Path::new), ask)?;
        let folders = real_folders(&names)?;
        self.ask_to_share(&mut agreements, folders.iter().map(PathBuf::as_path), ask)?;

        // A link followed before the question may lead elsewhere now.
        if real_folders(&names)? != folders {
            return Err("The shared folders have changed: try again.".to_string());
        }
        folders
            .into_iter()
            .map(|folder| folder.into_os_string().into_string())
            .collect::<Result<_, _>>()
            .map_err(|_| "Invalid shared folder path.".to_string())
    }

    fn ask_to_share<'a>(
        &self,
        agreements: &mut Agreements,
        folders: impl Iterator<Item = &'a Path>,
        ask: &dyn Fn(Question) -> Answer,
    ) -> Result<(), String> {
        // Sharing a folder shares its subfolders too.
        let unknown: Vec<PathBuf> = folders
            .map(|folder| PathBuf::from(path_for_js(folder)))
            .filter(|folder| !agreements.folders.iter().any(|known| folder.starts_with(known)))
            .collect();
        for asked in unknown.chunks(FOLDERS_PER_WINDOW) {
            let refused = "You did not allow mPlay3r to share these folders.";
            self.ask(agreements, refused, share_question(asked), ask)?;
        }
        agreements.folders.extend(unknown);
        Ok(())
    }

    /// Before contacting the computers a playlist cites.
    pub fn allow_servers(&self, servers: &[String], ask: &dyn Fn(Question) -> Answer) -> Result<(), String> {
        let mut agreements = self.agreements.lock().map_err(|_| "Confirmation unavailable.".to_string())?;
        for asked in servers.chunks(FOLDERS_PER_WINDOW) {
            let refused = "You did not allow mPlay3r to contact these computers.";
            self.ask(&mut agreements, refused, servers_question(asked), ask)?;
        }
        Ok(())
    }

    /// `file` is canonical, and one of those the user has opened.
    pub fn allow_tags(
        &self,
        file: &Path,
        patch: &AudioTagPatch,
        ask: &dyn Fn(Question) -> Answer,
    ) -> Result<(), String> {
        let fields = changed_fields(patch);
        if fields.is_empty() {
            return Err("At least one non-empty tag field (title, artist, or album) is required.".to_string());
        }
        let mut agreements = self.agreements.lock().map_err(|_| "Confirmation unavailable.".to_string())?;
        if agreements.all_tagged_files || agreements.tagged_files.contains(file) {
            return Ok(());
        }
        let refused = "You did not allow mPlay3r to change this file.";
        match self.ask(&mut agreements, refused, tags_question(file, &fields), ask)? {
            Answer::AcceptAll => agreements.all_tagged_files = true,
            _ => {
                agreements.tagged_files.insert(file.to_path_buf());
            }
        }
        Ok(())
    }
}

/// The folders asked for, with the checks and the messages of the LAN server. Does not look at the disk.
fn folder_names(raw_folders: &[String]) -> Result<Vec<&str>, String> {
    if raw_folders.is_empty() {
        return Err("At least one shared folder must be specified.".to_string());
    }
    let mut names = Vec::new();
    for raw in raw_folders {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err("Invalid shared folder path.".to_string());
        }
        if Path::new(trimmed).components().any(|part| part == Component::ParentDir) {
            return Err("Relative parent traversal (..) is forbidden in shared folders.".to_string());
        }
        names.push(trimmed);
    }
    Ok(names)
}

/// The folders as they will be shared.
fn real_folders(names: &[&str]) -> Result<Vec<PathBuf>, String> {
    let mut folders = Vec::new();
    for name in names {
        let folder = fs::canonicalize(name).map_err(|_| format!("Shared folder does not exist: {name}"))?;
        if !folder.is_dir() {
            return Err(format!("Shared path is not a directory: {name}"));
        }
        if !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    Ok(folders)
}

fn share_question(folders: &[PathBuf]) -> Question {
    let list: Vec<String> = folders.iter().map(|folder| shown(folder)).collect();
    Question {
        title: "Share this music on your network?",
        text: format!(
            "mPlay3r or one of its plugins asks to share these folders and everything in them:\n\n{}\n\n\
             Anyone on your network who has the PIN could list and play this music.\n\
             If you agree, mPlay3r will not ask again for these folders until you close it.",
            list.join("\n")
        ),
        accept: "Share",
        accept_all: None,
        refuse: "Do not share",
    }
}

fn servers_question(servers: &[String]) -> Question {
    let list: Vec<String> = servers.iter().map(|server| shown(Path::new(server))).collect();
    Question {
        title: "Contact another computer?",
        text: format!(
            "This playlist has files on another computer:\n\n{}\n\n\
             To find them, Windows would connect to it, and could send it your sign-in details.\n\
             Agree only if you know this computer.",
            list.join("\n")
        ),
        accept: "Connect",
        accept_all: None,
        refuse: "Do not connect",
    }
}

fn changed_fields(patch: &AudioTagPatch) -> Vec<&'static str> {
    [("title", &patch.title), ("artist", &patch.artist), ("album", &patch.album)]
        .into_iter()
        .filter(|(_, value)| value.as_deref().is_some_and(|text| !text.trim().is_empty()))
        .map(|(name, _)| name)
        .collect()
}

fn tags_question(file: &Path, fields: &[&str]) -> Question {
    Question {
        title: "Change this music file?",
        text: format!(
            "mPlay3r or one of its plugins asks to write information ({}) in this file:\n\n{}\n\n\
             If you allow it, mPlay3r will not ask again for this file, or for any file, until you close it.",
            fields.join(", "),
            shown(file)
        ),
        accept: "Allow for this file",
        accept_all: Some("Allow for all files"),
        refuse: "Do not allow",
    }
}

/// A path on one line, without the invisible characters that would show another one than the real one.
fn shown(path: &Path) -> String {
    path_for_js(path)
        .chars()
        .map(|c| match c {
            '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}' | '\u{61c}' => '\u{fffd}',
            c if c.is_control() => '\u{fffd}',
            c => c,
        })
        .collect()
}

/// Asks again until the answer is a refusal, or an agreement which took the time to read.
fn deliberate(shortest: Duration, mut ask: impl FnMut() -> Answer) -> Answer {
    loop {
        let opened = Instant::now();
        let answer = ask();
        if answer == Answer::Refuse || opened.elapsed() >= shortest {
            return answer;
        }
    }
}

/// Shows a question over the window of the application, and waits for the answer. Must not run on the main thread, which
/// draws the window. Closing it is a refusal.
pub fn ask_in_window(window: &tauri::Window, question: Question) -> Answer {
    deliberate(SHORTEST_READING, || show_window(window, &question))
}

fn show_window(window: &tauri::Window, question: &Question) -> Answer {
    let Question { title, text, accept, accept_all, refuse } = question;
    let buttons = match accept_all {
        Some(all) => MessageDialogButtons::YesNoCancelCustom((*accept).into(), (*all).into(), (*refuse).into()),
        None => MessageDialogButtons::OkCancelCustom((*accept).into(), (*refuse).into()),
    };
    let (answered, answer) = mpsc::channel();
    window
        .dialog()
        .message(text.as_str())
        .title(*title)
        .kind(MessageDialogKind::Warning)
        .buttons(buttons)
        .parent(window)
        .show_with_result(move |result| {
            let _ = answered.send(result);
        });
    match answer.recv() {
        Ok(MessageDialogResult::Custom(button)) if button == *accept => Answer::Accept,
        Ok(MessageDialogResult::Custom(button)) if Some(button.as_str()) == *accept_all => Answer::AcceptAll,
        // Also when the application closes before any answer.
        _ => Answer::Refuse,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Folders with a file each, removed at the end.
    struct Folders(PathBuf);

    impl Folders {
        fn new(prefix: &str, names: &[&str]) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("mplay3r_confirm_{prefix}_{nanos}"));
            for name in names {
                fs::create_dir_all(dir.join(name)).unwrap();
            }
            Self(fs::canonicalize(dir).unwrap())
        }

        fn path(&self, name: &str) -> String {
            self.0.join(name).to_string_lossy().into_owned()
        }
    }

    impl Drop for Folders {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Someone who always gives the same answer, and the texts of the questions.
    struct User(Answer, RefCell<Vec<String>>);

    impl User {
        fn new(answer: Answer) -> Self {
            Self(answer, RefCell::default())
        }

        fn answer(&self, question: Question) -> Answer {
            self.1.borrow_mut().push(question.text);
            self.0
        }

        fn questions(&self) -> usize {
            self.1.borrow().len()
        }
    }

    fn share(confirmations: &Confirmations, folders: &[String], user: &User) -> Result<Vec<String>, String> {
        confirmations.allow_shared_folders(folders, &|question| user.answer(question))
    }

    #[test]
    fn an_agreement_given_at_once_is_asked_again() {
        let shortest = Duration::from_millis(60);
        let count = |answer: Answer, waits: &[u64]| {
            let mut asked = 0;
            let result = deliberate(shortest, || {
                std::thread::sleep(Duration::from_millis(waits[asked]));
                asked += 1;
                answer
            });
            assert_eq!(result, answer);
            asked
        };
        assert_eq!(count(Answer::Accept, &[0, 0, 80]), 3);
        assert_eq!(count(Answer::AcceptAll, &[0, 80]), 2);
        assert_eq!(count(Answer::Refuse, &[0]), 1);
    }

    #[test]
    fn a_folder_is_not_shared_without_the_agreement_of_the_user() {
        let dirs = Folders::new("share", &["music/rock", "other"]);
        let confirmations = Confirmations::default();
        let (yes, no) = (User::new(Answer::Accept), User::new(Answer::Refuse));

        let refused = share(&confirmations, &[dirs.path("music")], &no).unwrap_err();
        assert_eq!(refused, "You did not allow mPlay3r to share these folders.");
        assert!(no.1.borrow()[0].contains(&path_for_js(Path::new(&dirs.path("music")))));

        // The page insists: no other window opens.
        let insisted = share(&confirmations, &[dirs.path("music")], &yes).unwrap_err();
        assert!(insisted.contains("will not ask again for 10 s"), "{insisted}");
        assert_eq!(yes.questions(), 0);

        let confirmations = Confirmations::default();
        assert_eq!(share(&confirmations, &[dirs.path("music")], &yes).unwrap(), [dirs.path("music")]);
        // Known until the end, like what it contains, but not the others.
        share(&confirmations, &[dirs.path("music"), dirs.path("music/rock")], &yes).unwrap();
        assert_eq!(yes.questions(), 1);
        share(&confirmations, &[dirs.path("music"), dirs.path("other")], &yes).unwrap();
        assert_eq!(yes.questions(), 2);
        assert!(!yes.1.borrow()[1].contains(&dirs.path("music")));
    }

    #[test]
    fn impossible_folders_are_refused_without_a_question() {
        let dirs = Folders::new("invalid", &["music"]);
        let user = User::new(Answer::Accept);
        for (folder, message) in [
            ("  ".to_string(), "Invalid shared folder path."),
            ("/mu\0sic".to_string(), "Invalid shared folder path."),
            // As a page writes it: Windows resolves `..` when it is added to a path with a `\\?\` prefix.
            (format!("{}/../music", path_for_js(&dirs.0)), "Relative parent traversal"),
            (dirs.path("missing"), "Shared folder does not exist"),
        ] {
            let error = share(&Confirmations::default(), &[dirs.path("music"), folder], &user).unwrap_err();
            assert!(error.contains(message), "{error}");
        }
        assert!(share(&Confirmations::default(), &[], &user).is_err());
        assert_eq!(user.questions(), 0);
    }

    #[test]
    fn many_folders_are_all_shown() {
        let names: Vec<String> = (0..20).map(|i| format!("folder {i:02}")).collect();
        let dirs = Folders::new("many", &names.iter().map(String::as_str).collect::<Vec<_>>());
        let paths: Vec<String> = names.iter().map(|name| dirs.path(name)).collect();
        let user = User::new(Answer::Accept);
        share(&Confirmations::default(), &paths, &user).unwrap();
        assert_eq!(user.questions(), 3);
        let shown = user.1.borrow().join("\n");
        assert!(names.iter().all(|name| shown.contains(name)));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_shown_and_shared_as_the_folder_it_leads_to() {
        use std::os::unix::fs::symlink;
        let dirs = Folders::new("link", &["music", "private"]);
        let link = dirs.path("link");
        symlink(dirs.path("music"), &link).unwrap();
        let confirmations = Confirmations::default();
        let user = User::new(Answer::Accept);
        assert_eq!(share(&confirmations, std::slice::from_ref(&link), &user).unwrap(), [dirs.path("music")]);
        assert!(user.1.borrow()[0].contains(&dirs.path("music")) && !user.1.borrow()[0].contains(&link));

        // The same path, now leading elsewhere, needs another agreement.
        let relink = || {
            fs::remove_file(&link).unwrap();
            symlink(dirs.path("private"), &link).unwrap();
        };
        relink();
        assert!(share(&confirmations, std::slice::from_ref(&link), &User::new(Answer::Refuse)).is_err());

        // Changed while the window is open.
        fs::remove_file(&link).unwrap();
        symlink(dirs.path("music"), &link).unwrap();
        let swapped = Confirmations::default().allow_shared_folders(std::slice::from_ref(&link), &|_| {
            relink();
            Answer::Accept
        });
        assert_eq!(swapped.unwrap_err(), "The shared folders have changed: try again.");
    }

    #[test]
    fn tags_are_confirmed_once_for_a_file_or_for_all() {
        let patch = AudioTagPatch { title: Some("New".to_string()), artist: Some(" ".to_string()), album: None };
        let confirmations = Confirmations::default();
        let allow = |file: &str, user: &User| {
            confirmations.allow_tags(Path::new(file), &patch, &|question| user.answer(question))
        };
        let (one, all, no) = (User::new(Answer::Accept), User::new(Answer::AcceptAll), User::new(Answer::Refuse));

        allow("/music/a.mp3", &one).unwrap();
        allow("/music/a.mp3", &one).unwrap();
        assert_eq!(one.questions(), 1);
        let question = one.1.borrow()[0].clone();
        assert!(question.contains("(title)") && question.contains("/music/a.mp3") && !question.contains("New"));

        assert!(allow("/music/b.mp3", &no).is_err());
        assert!(allow("/music/b.mp3", &all).unwrap_err().contains("will not ask again"));
        confirmations.agreements.lock().unwrap().quiet_until = None;
        allow("/music/b.mp3", &all).unwrap();
        allow("/music/c.mp3", &no).unwrap();
        assert_eq!((all.questions(), no.questions()), (1, 1));

        let empty = AudioTagPatch { title: None, artist: None, album: None };
        assert!(confirmations.allow_tags(Path::new("/music/a.mp3"), &empty, &|_| Answer::Accept).is_err());
    }

    #[test]
    fn each_refusal_doubles_the_silence_and_an_agreement_ends_it() {
        let confirmations = Confirmations::default();
        let ask = |answer: Answer| {
            let mut agreements = confirmations.agreements.lock().unwrap();
            let question = tags_question(Path::new("/a.mp3"), &["title"]);
            let _ = confirmations.ask(&mut agreements, "No.", question, &|_| {
                assert!(confirmations.is_waiting());
                answer
            });
            let left = agreements.quiet_until.map(|until| until.saturating_duration_since(Instant::now()));
            agreements.quiet_until = None;
            left.map_or(0, |left| left.as_secs_f32().round() as u64)
        };
        let pauses: Vec<u64> = (0..8).map(|_| ask(Answer::Refuse)).collect();
        assert_eq!(pauses, [10, 20, 40, 80, 160, 320, 600, 600]);
        assert_eq!(ask(Answer::Accept), 0);
        assert_eq!(ask(Answer::Refuse), 10);
        assert!(!confirmations.is_waiting());
    }

    #[test]
    fn a_path_cannot_disguise_itself() {
        assert_eq!(shown(Path::new("/a\n\nb\u{202e}3pm.exe\u{200b}é")), "/a\u{fffd}\u{fffd}b\u{fffd}3pm.exe\u{fffd}é");
    }
}
