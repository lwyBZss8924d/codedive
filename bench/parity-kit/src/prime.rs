//! Everything the checks need to know about Prime Agent.
pub use crate::common::*;
use crate::term::Term;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::time::Instant;

pub const PRODUCT: &str = "prime-agent v0.10.10";
pub const ECHOES_PROMPT_IN_NEW_LINES: bool = true;
/// On screen once a new chat is attached to its session: the token count of the status line.
pub const READY: &str = "0 (0%)";
/// Prime inserts a separator before the untouched suffix, even when it starts with a space.
pub fn inserted_path(prefix: &str, path: &str, suffix: &str) -> String {
    format!("{prefix}@{path} {suffix}").trim_end().to_string()
}

pub fn input_visible(screen: &str) -> bool {
    screen.lines().any(|line| line.trim() == ">")
}

// A carriage return before raw mode becomes LF (Shift+Enter under Kitty).
pub const EARLY_ENTER: &str = "\x1b[13u";
pub const ARCHIVE_NAME: &str = "prime-agent";
pub const PROJECT_CONFIG: &str = ".prime/agent";
pub const PAGE_UP: &[u8] = b"\x1b[5~";
pub const PICKER: &[u8] = b"\x1b[D";
pub const PICKER_READY: &str = "Enter/→ open";
pub const ALLOWS_SIDE_SCHEMA: bool = true;
pub const ENTER: &[u8] = b"\r";
pub const SIDE_FOLLOW_UP: &str = "more11"; // the side pane owns the input
pub const FOLLOW_UP: &[u8] = b"\x1b[13;3u"; // alt+enter
pub const STOP: &[u8] = b"\x1b[27u"; // escape
pub const QUIT: &[u8] = b"\x1b[100;5u"; // ctrl+d on an empty input box

/// One installation with its own state folder, project folder and background service.
pub struct Product {
    pub root: PathBuf,
    pub extra_env: Vec<(&'static str, std::ffi::OsString)>,
    pub agent: PathBuf,
    pub project: PathBuf,
    package: PathBuf,
}

impl Product {
    pub fn new(name: &str, provider: &str, settings: Value) -> Self {
        let package = PathBuf::from(std::env::var_os("PI_PACKAGE_DIR").expect("PI_PACKAGE_DIR names the unpacked release"));
        let catalog = std::env::var_os("SAVED_CATALOG").map(|_|
            std::fs::read_to_string(package.join("models.bundled.json")).expect("packaged list of models"));
        let (root, agent, project) = installation(name, provider, settings, catalog);
        Self { root, agent, project, extra_env: vec![], package }
    }

    pub fn command(&self, arguments: &[&str]) -> Command {
        let mut command = Command::new(self.package.join("prime-agent"));
        command.args(arguments).current_dir(&self.project).env_clear();
        for name in ["PATH", "PI_PACKAGE_DIR", "PRIME_AGENT_KERNEL_VENV", "NODE_EXTRA_CA_CERTS"] {
            if let Some(value) = std::env::var_os(name) {
                command.envs([(name, value)]);
            }
        }
        command.envs([("HOME", &self.root), ("TMPDIR", &self.root)]);
        command.envs([("PRIME_AGENT_CODING_AGENT_DIR", &self.agent), ("PRIME_AGENT_DAEMON_SOCKET", &self.root.join("door.sock"))]);
        command.envs([("DO_NOT_TRACK", "1"), ("PI_OFFLINE", "1"), ("TERM", "xterm-ghostty"), ("TERM_PROGRAM", "ghostty")]);
        for (key, value) in &self.extra_env { command.env(key,value); }
        command
    }

    pub fn chat(&self, arguments: &[&str]) -> Result<Term, String> {
        Term::spawn(self.command(arguments))
    }

    pub fn cold_chat(&self) -> Result<Term, String> { self.chat(&[]) }

    pub fn new_chat(&self) -> Result<Term, String> {
        let term = self.chat(&[])?;
        term.see(30.0, READY)?;
        Ok(term)
    }

    pub fn resume(&self, session: &str) -> Result<Term, String> {
        self.chat(&["--resume", session])
    }

    pub fn attach(&self, session: &str) -> Result<Term, String> {
        self.chat(&["attach", session])
    }

    pub fn traced_chat(&self, path: &Path) -> Result<Term, String> {
        Term::spawn(traced(self.command(&[]), path))
    }

    pub fn stop_turn(&self, term: &mut Term) { term.send(STOP); }

    pub fn prompt(&self, text: &str) -> String { text.into() }

    pub fn list(&self) -> Vec<Value> {
        let Ok(output) = self.run(&["list", "--json"], None) else { return vec![]; };
        let list: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
        list.as_array().or(list["sessions"].as_array()).cloned().unwrap_or_default()
    }

    pub fn stop(&self, session: &str) -> Result<Output, String> {
        self.run(&["stop", session, "--json"], None)
    }

    pub fn shutdown(&self) -> Result<Output, String> {
        self.run(&["shutdown", "--force", "--json"], None)
    }

    /// The saved session files, oldest first.
    pub fn session_files(&self) -> Vec<PathBuf> {
        let mut files: Vec<_> = std::fs::read_dir(self.agent.join("sessions")).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
        files.retain(|path| path.extension().is_some_and(|extension| extension == "jsonl"));
        files.sort();
        files
    }
}

impl Drop for Product {
    fn drop(&mut self) {
        let _ = self.shutdown();
        cleanup(&self.root);
    }
}

pub fn joined_busy(screen: &str) -> bool {
    screen.contains("ask39") && (screen.contains("first-39 half-39") || screen.contains("Waiting ·"))
}

pub fn interrupted(_: &str) -> bool { false }
pub fn status_row(before: &str, screen: &str) -> Option<usize> {
    fn status(line: &str) -> Option<&str> {
        let (left, percent) = line.trim().strip_prefix("← manage ")?.strip_suffix("%)")?.rsplit_once(" (")?;
        percent.parse::<u64>().ok()?;
        let (model, tokens) = left.trim().rsplit_once(' ').unwrap_or(("", left.trim()));
        tokens.parse::<u64>().ok()?;
        Some(model)
    }
    before.lines().zip(screen.lines()).position(|(a, b)| status(a).is_some() && status(a) == status(b))
}

pub fn role(words: &[std::borrow::Cow<'_, str>]) -> Role {
    let product = Path::new(&*words[0]).file_name().is_some_and(|name| name == "prime-agent");
    match words.get(1).map(|word| &**word) {
        _ if words.iter().any(|word| word == "rlm.repl") => Role::Python,
        Some("worker") if product => Role::Session,
        Some("--mode") if product && words.get(2).is_some_and(|w| w == "daemon") => Role::Door,
        _ if product => Role::Ui,
        _ => Role::Other,
    }
}

/// From a chat with an empty input box: open the session list, search `name`, open it, and wait for its last line.
pub fn open_saved(term: &mut Term, name: &str, last_line: &str) -> Result<Instant, String> {
    let word = name.rsplit(' ').next().unwrap_or(name);
    term.send(b"\x1b[D"); // left arrow
    term.see(30.0, "Enter/→ open")?;
    // The list keeps the last search.
    term.send(&vec![0x7f; word.len()]);
    term.see(30.0, "Search sessions")?;
    term.send(word.as_bytes());
    // The search box shows only the last word, so the whole name is a result row.
    term.see(30.0, name)?;
    term.send(ENTER);
    term.see(30.0, last_line)
}
