//! Exercise the terminal, model service and session manager in a private state directory.
pub use crate::common::*;
use crate::term::Term;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

pub const PRODUCT: &str = "codedive";
pub const ECHOES_PROMPT_IN_NEW_LINES: bool = true;
pub const READY: &str = "ready>";
pub fn inserted_path(prefix: &str, path: &str, suffix: &str) -> String {
    format!("{prefix}@{path}{suffix}")
}

pub fn input_visible(screen: &str) -> bool {
    screen.lines().any(|line| matches!(line.trim(), "opening>" | READY))
}

pub const EARLY_ENTER: &str = "\r";
pub const ARCHIVE_NAME: &str = "codedive";
pub const PROJECT_CONFIG: &str = ".codedive";
pub const PAGE_UP: &[u8] = b"\x1b[5~";
pub const PICKER: &[u8] = b"\x1b[D";
pub const PICKER_READY: &str = "Sessions";
pub const ALLOWS_SIDE_SCHEMA: bool = false;
pub const ENTER: &[u8] = b"\r";
pub const SIDE_FOLLOW_UP: &str = "/btw more11"; // repeat the command on the same connection
pub const FOLLOW_UP: &[u8] = b"\x1b[13;3u"; // Alt+Enter
pub const STOP: &[u8] = b"\x1b";
pub const QUIT: &[u8] = b"\x04";

pub struct Product {
    pub root: PathBuf,
    pub extra_env: Vec<(&'static str, std::ffi::OsString)>,
    pub agent: PathBuf,
    pub project: PathBuf,
    binary: PathBuf,
    daemon: Mutex<Option<Child>>,
}

fn binary() -> PathBuf {
    let path = std::env::var_os("CODEDIVE_BIN").map(PathBuf::from)
        .or_else(|| std::env::var_os("CODEDIVE_PACKAGE_DIR").map(|dir| Path::new(&dir).join("codedive")));
    path.map(|p| std::path::absolute(&p).unwrap_or(p)).unwrap_or_else(|| "codedive".into())
}

// Fixture capabilities are selected for the entire run. A trial name or
// expected answer never changes tool permissions or interpreter choice.
fn configure(mut settings: Value, python: Option<&str>, library: Option<&str>,
             shell: bool, edit: bool, children: bool) -> Result<Value, &'static str> {
    if !settings.is_object() || settings.get("tools").is_some_and(|tools| !tools.is_object()) {
        return Err("expected object settings and tool policy");
    }
    match (python, library) {
        (None, None) => {}
        (Some(exe), Some(dir)) if Path::new(exe).is_absolute() && Path::new(dir).is_absolute()
                && !dir.contains(':') && settings.get("cell").is_none() => {
            settings["cell"] = json!({"python": exe, "library": dir});
        }
        _ => return Err("supply absolute CODEDIVE_KIT_PYTHON and CODEDIVE_KIT_LIBRARY together, without a second cell configuration"),
    }
    for (enable, name) in [(shell, "allowShell"), (edit, "allowEdit"), (children, "allowSubagents")] {
        if enable {
            if settings["tools"].get(name).is_some() { return Err("conflicting tool policy in fixture"); }
            settings["tools"][name] = json!(true);
        }
    }
    Ok(settings)
}

fn fixture_path(name: &'static str) -> Result<Option<String>, &'static str> {
    // The original OsString can contain private host paths. Discard
    // it here so no diagnostic can format its rejected bytes.
    std::env::var_os(name).map(|value| value.into_string().map_err(|_| name)).transpose()
}

// Unit tests have no product that could answer.
fn switches() -> bool {
    cfg!(test) || std::env::vars_os().any(|(name, _)| name.to_string_lossy().starts_with("CODEDIVE_KIT_"))
}

static SAVED: OnceLock<Result<Value, &'static str>> = OnceLock::new();

/// Without switches the kit does what a user does: it says yes at the first start and uses what the product saves.
fn first_start(binary: PathBuf) -> Result<Value, &'static str> {
    use std::os::unix::fs::PermissionsExt;
    let (root, agent, project) = installation("first", "http://127.0.0.1:1/v1", json!({}), None);
    let product = Product { root, agent, project, extra_env: vec![], binary, daemon: Mutex::new(None) };
    let mut term = product.cold_chat().map_err(|_| "the first start failed")?;
    term.see(5.0, "Allow this? [y/N]").map_err(|_| "the first start did not ask")?;
    term.send(b"y\r");
    term.see(10.0, READY).map_err(|_| "no chat opened after the first answer")?;
    term.send(QUIT);
    if !term.exit(5.0).is_some_and(|status| status.success()) { return Err("the first chat did not end properly"); }
    let mut shutdown = product.base_command();
    shutdown.args(["shutdown", "--force"]);
    let ended = capture(shutdown, &[], std::time::Duration::from_secs(5));
    if !ended.is_ok_and(|output| output.status.success()) { return Err("the shutdown after the first chat failed"); }
    let file = product.agent.join("settings.json");
    let private = file.symlink_metadata().is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o77 == 0);
    let saved: Value = serde_json::from_slice(&std::fs::read(file).unwrap_or_default()).unwrap_or_default();
    // Without Python a yes still allows the shell and edits.
    let path = |name: &str| saved["cell"][name].as_str().is_some_and(|path| Path::new(path).is_absolute());
    let python = path("python") && path("library");
    let tools = ["allowShell", "allowEdit", "allowSubagents"].map(|name| saved["tools"][name].as_bool());
    if !private || tools != [Some(true), Some(true), Some(python)] || saved.get("cell").is_some() != python {
        return Err("the first answer was not saved completely");
    }
    Ok(saved)
}

fn python() -> Option<String> {
    if switches() { return std::env::var("CODEDIVE_KIT_PYTHON").ok(); }
    // The first start lists processes itself when it cleans up, so this must not wait for it.
    SAVED.get()?.as_ref().ok()?["cell"]["python"].as_str().map(String::from)
}

fn fixture_settings(settings: Value) -> Result<Value, &'static str> {
    if !switches() {
        let saved = SAVED.get_or_init(|| first_start(binary())).as_ref().map_err(|reason| *reason)?;
        let (tools, cell) = (&saved["tools"], &saved["cell"]);
        let allowed = |name: &str| tools[name] == true;
        return configure(settings, cell["python"].as_str(), cell["library"].as_str(),
            allowed("allowShell"), allowed("allowEdit"), allowed("allowSubagents"));
    }
    let mut settings = configure(settings, fixture_path("CODEDIVE_KIT_PYTHON")?.as_deref(),
        fixture_path("CODEDIVE_KIT_LIBRARY")?.as_deref(),
        std::env::var("CODEDIVE_KIT_SHELL").as_deref() == Ok("1"),
        std::env::var("CODEDIVE_KIT_EDIT").as_deref() == Ok("1"),
        std::env::var("CODEDIVE_KIT_CHILDREN").as_deref() == Ok("1"))?;
    // To allow nothing is an answer too. Without one the first input of a trial would answer the question.
    if settings.get("tools").or(settings.get("cell")).is_none() { settings["tools"] = json!({}); }
    Ok(settings)
}

fn cell_process(words: &[std::borrow::Cow<'_, str>], python: Option<&str>) -> bool {
    let Some(exe) = python else { return false; };
    Path::new(exe).is_absolute() && words.len() >= 6 &&
        words.iter().take(6).map(|word| word.as_ref()).eq([exe, "-P", "-s", "-B", "-X", "codedive-cell=3"])
}

impl Product {
    pub fn new(name: &str, provider: &str, settings: Value) -> Self {
        // The shared constructor returns Self. Invalid run inputs are a
        // CLI usage error before installation, never a product verdict.
        let settings = fixture_settings(settings).unwrap_or_else(|reason| {
            use std::io::Write;
            let _ = writeln!(std::io::stderr(), "parity-kit: invalid Codedive fixture configuration: {reason}");
            std::process::exit(2)
        });
        let models = ["fake-1", "fake-2"].map(|id| json!({
            "provider": "parity", "id": id, "contextWindow": 200_000, "maxTokens": 8000
        }));
        let catalog = json!({"schemaVersion": 1, "models": models}).to_string();
        let (root, agent, project) = installation(name, provider, settings, Some(catalog));
        use std::os::unix::fs::PermissionsExt;
        for name in ["settings.json", "models.json"] {
            std::fs::set_permissions(agent.join(name), std::fs::Permissions::from_mode(0o600))
                .expect("private fixture settings");
        }
        Self { root, agent, project, extra_env: vec![], binary: binary(), daemon: Mutex::new(None) }
    }

    fn socket(&self) -> PathBuf { self.root.join("door.sock") }

    fn base_command(&self) -> Command {
        let mut cmd = Command::new(&self.binary);
        cmd.current_dir(&self.project).env_clear();
        for name in ["PATH", "NODE_EXTRA_CA_CERTS"] {
            if let Some(value) = std::env::var_os(name) { cmd.envs([(name, value)]); }
        }
        cmd.envs([("HOME", &self.root), ("TMPDIR", &self.root), ("CODEDIVE_STATE_DIR", &self.agent), ("CODEDIVE_HOME", &self.agent)])
            .envs([("DO_NOT_TRACK", "1"), ("PI_OFFLINE", "1"), ("TERM", "xterm-ghostty")]);
        for (key, value) in &self.extra_env { cmd.env(key,value); }
        cmd
    }

    pub fn command(&self, args: &[&str]) -> Command {
        let mut cmd = self.base_command();
        match args {
            ["-p" | "--mode" | "prompt" | "mcp" | "factory" | "session" | "update" | "package" | "skills", ..] | ["--version" | "-v" | "--help" | "-h" | "help" | "--no-session", ..] | [_, "--help"] => { cmd.args(args); }
            _ => {
                cmd.arg("--socket").arg(self.socket());
                match args {
                    [] | ["--resume", _] => {
                        cmd.arg("ui").arg(&self.agent).args(["--sync", "--catalog"]).args(args);
                    }
                    ["shutdown"] => { cmd.arg("shutdown").arg(&self.agent); }
                    ["serve"] => { cmd.arg("serve").arg(&self.agent); }
                    _ => { cmd.args(args); }
                }
            }
        }
        cmd
    }

    fn start(&self, trace: Option<&Path>) -> Result<(), String> {
        let mut door = self.daemon.lock().unwrap();
        if let Some(child) = door.as_mut() {
            if child.try_wait().map_err(|e| e.to_string())?.is_none() { return Ok(()); }
        }
        let mut command = self.command(&["serve"]);
        if let Some(path) = trace { command = traced(command, path); }
        let mut child = command.stdin(Stdio::null()).stdout(Stdio::null())
            .stderr(Stdio::null()).spawn().map_err(|e| format!("start service: {e}"))?;
        let ready = until(5.0, || child.try_wait().ok().flatten().is_some() || self.socket().exists());
        *door = Some(child);
        if !ready || !self.socket().exists() { return Err("service did not open its socket".into()); }
        Ok(())
    }

    /// Start without pre-launching a manager. The startup rows must observe cold input.
    pub fn cold_chat(&self) -> Result<Term, String> {
        Term::spawn(self.base_command())
    }

    pub fn chat(&self, arguments: &[&str]) -> Result<Term, String> {
        self.start(None)?;
        Term::spawn(self.command(arguments))
    }

    pub fn traced_chat(&self, path: &Path) -> Result<Term, String> {
        // The UI and the independently started service must both contribute to row 66.
        self.start(Some(path))?;
        Term::spawn(traced(self.command(&[]), path))
    }

    pub fn new_chat(&self) -> Result<Term, String> {
        let term = self.chat(&[])?;
        term.see(10.0, READY)?;
        Ok(term)
    }

    pub fn resume(&self, session: &str) -> Result<Term, String> {
        self.chat(&["--resume", session])
    }

    pub fn attach(&self, session: &str) -> Result<Term, String> {
        Term::spawn(self.command(&["attach", session]))
    }

    pub fn prompt(&self, text: &str) -> String {
        text.to_owned()
    }

    pub fn stop_turn(&self, term: &mut Term) {
        term.send(STOP);
    }

    // The public CLI can start a door when listing. Observe the existing listener only.
    pub fn list(&self) -> Vec<Value> {
        #[cfg(target_os = "linux")]
        return self.live_list().unwrap_or_default();
        #[cfg(not(target_os = "linux"))]
        Vec::new()
    }

    #[cfg(target_os = "linux")]
    fn live_list(&self) -> Option<Vec<Value>> {
        use std::io::{ErrorKind, Read, Write};
        use std::time::Duration;

        let deadline = Instant::now() + Duration::from_secs(5);
        let (mut socket, pid) = existing_door(&self.socket())?;
        let request = format!("{}\n", json!({"op": "list", "cwd": self.project.to_str()?}));
        let mut pending = request.as_bytes();
        let mut reply = Vec::new();
        let mut buffer = [0; 8192];
        while Instant::now() < deadline {
            if !pending.is_empty() {
                match socket.write(pending) {
                    Ok(n) if n != 0 => {
                        pending = &pending[n..];
                        continue;
                    }
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                    _ => return None,
                }
            } else {
                match socket.read(&mut buffer) {
                    Ok(0) => return None,
                    Ok(n) => {
                        let newline = buffer[..n].iter().position(|&byte| byte == b'\n');
                        let record = &buffer[..newline.map_or(n, |end| end + 1)];
                        if reply.len() + record.len() > 128 * 1024 {
                            return None;
                        }
                        reply.extend_from_slice(record);
                        if newline.is_some() {
                            let response: Value = serde_json::from_slice(&reply).ok()?;
                            if response["type"] == "error" || response.get("error").is_some() ||
                                response["pid"].as_i64() != Some(i64::from(pid)) {
                                return None;
                            }
                            return response["sessions"].as_array().cloned();
                        }
                        continue;
                    }
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {}
                    Err(_) => return None,
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        None
    }

    pub fn stop(&self, session: &str) -> Result<Output, String> { self.run(&["stop", session], None) }

    pub fn shutdown(&self) -> Result<Output, String> {
        let output = self.run(&["shutdown"], None)?;
        if let Some(child) = self.daemon.lock().unwrap().as_mut() {
            if !until(2.0, || child.try_wait().ok().flatten().is_some()) { return Err("service did not exit".into()); }
        }
        Ok(output)
    }

    pub fn session_files(&self) -> Vec<PathBuf> {
        let mut files = Vec::new();
        for entry in std::fs::read_dir(self.agent.join("sessions")).into_iter().flatten().flatten() {
            let file = entry.path();
            if file.extension().is_some_and(|e| e == "jsonl") { files.push(file); }
        }
        files.sort_by_key(|p| (p.metadata().and_then(|m| m.modified()).ok(), p.clone()));
        files
    }
}

#[cfg(target_os = "linux")]
fn existing_door(path: &Path) -> Option<(std::os::unix::net::UnixStream, i32)> {
    use nix::libc;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::net::UnixStream;

    // Linux sockaddr_un has a zero pathname terminator. Mirror the product's
    // proc-fd spelling for long paths and keep that directory open during connect.
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    let (directory, short_path);
    let bytes = if path.as_os_str().len() < address.sun_path.len() {
        path.as_os_str().as_bytes()
    } else {
        directory = std::fs::File::open(path.parent()?).ok()?;
        short_path = format!("/proc/self/fd/{}/{}", directory.as_raw_fd(), path.file_name()?.to_str()?);
        short_path.as_bytes()
    };
    if bytes.is_empty() || bytes.contains(&0) || bytes.len() >= address.sun_path.len() {
        return None;
    }
    address.sun_family = libc::AF_UNIX as libc::sa_family_t;
    for (slot, &byte) in address.sun_path.iter_mut().zip(bytes) {
        *slot = byte as libc::c_char;
    }

    // Connect must also be nonblocking in case the listener's queue is full.
    let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK, 0) };
    if raw < 0 {
        return None;
    }
    // Transfer the new descriptor immediately so all early returns close it.
    let socket = unsafe { UnixStream::from_raw_fd(raw) };
    let connected = unsafe {
        libc::connect(socket.as_raw_fd(), (&address as *const libc::sockaddr_un).cast(),
                      std::mem::size_of_val(&address) as libc::socklen_t)
    };
    if connected != 0 {
        return None;
    }

    let mut peer = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let expected = std::mem::size_of_val(&peer) as libc::socklen_t;
    let mut length = expected;
    let read = unsafe {
        libc::getsockopt(socket.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED,
                         (&mut peer as *mut libc::ucred).cast(), &mut length)
    };
    if read != 0 || length != expected || peer.pid <= 1 || peer.uid != unsafe { libc::geteuid() } {
        return None;
    }
    // Role classification already requires the PID to belong to this kit.
    if process(peer.pid)?.role != Role::Door {
        return None;
    }
    Some((socket, peer.pid))
}

impl Drop for Product {
    fn drop(&mut self) {
        if self.socket().exists() { let _ = self.shutdown(); }
        if let Some(mut child) = self.daemon.get_mut().unwrap().take() {
            if matches!(child.try_wait(), Ok(None)) {
                let _ = child.kill();
                until(0.15, || !matches!(child.try_wait(), Ok(None)));
            }
        }
        cleanup(&self.root);
    }
}

pub fn joined_busy(screen: &str) -> bool {
    screen.contains("ask39") && screen.contains("first-39 half-39")
}

pub fn interrupted(text: &str) -> bool {
    text.lines().any(|line| line.starts_with("interrupted: "))
}

// The shared observer has a single status row. Preserve both pieces of
// Codedive chrome on that row. Do not search the transcript for either
// marker. In particular, a model can print "idle" or a usage line.
pub fn frame(raw: String) -> String {
    let mut lines: Vec<_> = raw.split('\n').collect();
    if lines.len() != 36 || lines[35].trim_end() != READY ||
        !matches!(lines[34], "0 (0%)" | "running" | "idle") || usage(lines[0]).is_none() {
        return raw;
    }
    if lines[34] == "idle" && !lines[1].strip_prefix("› ").is_some_and(|prompt| !prompt.trim().is_empty()) {
        return raw;
    }
    let status = format!("{}\t{}", lines[0], lines[34]);
    lines[0] = &status;
    lines[34] = "";
    // Keep the user marker. An answer printed in the question slot must fail.
    lines.join("\n")
}

// Parse only complete headers. The saved model and its context limit
// must survive the transition from an empty chat to a completed turn.
fn usage(header: &str) -> Option<(&str, u64)> {
    let (model, limit) = if let Some(s) = header.strip_prefix("Codedive  ") {
        s.split_once("  context ")?
    } else {
        let (numbers, model) = header.split_once(" tokens  ")?;
        let (count, limit) = numbers.split_once(" / ")?;
        count.parse::<u64>().ok()?;
        (model, limit)
    };
    let limit = limit.parse::<u64>().ok()?;
    (!model.is_empty() && !model.contains(char::is_whitespace) && limit > 0).then_some((model, limit))
}

pub fn status_row(before: &str, screen: &str) -> Option<usize> {
    let original = before.lines().next()?;
    let current = screen.lines().next()?;
    if let Some(header) = original.strip_suffix("\t0 (0%)") {
        let expected = usage(header)?;
        let complete = current.strip_suffix("\tidle")?;
        if complete.contains(" tokens  ") && usage(complete)? == expected &&
            screen.lines().count() == 36 && screen.lines().last()?.trim_end() == READY {
            return Some(0);
        }
        return None;
    }
    // Historic four-line control: heading, completion, one answer, prompt.
    // It has no echoed input and never exempts an extra transcript line.
    let first = before.lines().zip(screen.lines()).take_while(|(a, b)| a.trim() == b.trim()).count();
    (screen.lines().count() == 4 && first == 1 && screen.lines().nth(1)? == "model p1 complete"
        && screen.lines().last()? == READY).then_some(first)
}

pub fn open_saved(term: &mut Term, name: &str, last_line: &str) -> Result<Instant, String> {
    term.send(b"\x1b[D");
    term.see(10.0, "Sessions")?;
    term.send(b"\x15");
    term.send(name.as_bytes());
    term.see(10.0, &format!("> {name}"))?;
    term.send(ENTER);
    term.see(10.0, last_line)
}

pub fn role(words: &[std::borrow::Cow<'_, str>]) -> Role {
    if words.is_empty() { return Role::Other; }
    if cell_process(words, python().as_deref()) ||
        (words.get(1).map(|s| s.as_ref()) == Some("-m") && words.get(2).map(|s| s.as_ref()) == Some("rlm.repl")) {
        return Role::Python;
    }
    if Path::new(&*words[0]).file_name() != binary().file_name() { return Role::Other; }
    let arg = |n: usize| words.get(n).map(|s| s.as_ref());
    match arg(if arg(1) == Some("--socket") { 3 } else { 1 }) {
        Some("serve" | "serve-command" | "serve-relay") => Role::Door,
        Some("--codedive-worker") if arg(5) == Some("serve") => Role::Door,
        // A relay or batch worker owns one request, never the durable session.
        Some("--codedive-worker") if arg(5) == Some("session") => Role::Session,
        Some("worker") => Role::Session,
        Some("ui" | "__screen" | "attach" | "-p") => Role::Ui,
        _ => Role::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_and_chrome_are_anchored_to_the_frame() {
        let mut rows = vec![""; 36];
        rows[0] = "Codedive  model  context 8192";
        rows[34] = "0 (0%)";
        rows[35] = READY;
        let before = frame(rows.join("\n"));
        rows[0] = "42 / 8192 tokens  model";
        rows[1] = "› original question";
        rows[2] = "original answer";
        rows[34] = "idle";
        for extra in ["idle", "› original question", "original answer", "WRONG", "42 / 8192 tokens  model"] {
            rows[3] = extra;
            let screen = frame(rows.join("\n"));
            assert_eq!(status_row(&before, &screen), Some(0));
            assert_eq!(screen.lines().skip(1).take(3).collect::<Vec<_>>(),
                ["› original question", "original answer", extra]);
        }
        rows[1] = "original question";
        assert_eq!(status_row(&before, &frame(rows.join("\n"))), None);
        rows[1] = "› original question";
        rows[34] = "idle extra";
        assert_eq!(status_row(&before, &frame(rows.join("\n"))), None);
        rows[34] = "idle";
        for invalid in ["42 / 4096 tokens  model", "42 / 8192 tokens  model extra", "42 / 8192 tokens  other", "wrong"] {
            rows[0] = invalid;
            assert_eq!(status_row(&before, &frame(rows.join("\n"))), None);
        }
    }


    #[test]
    fn children_require_a_separate_grant_and_respect_fixture_policy() {
        let original = json!({"tools":{"allowEdit":false}});
        let active = configure(original.clone(), None, None, false, false, true).unwrap();
        assert_eq!(active, json!({"tools":{"allowEdit":false, "allowSubagents":true}}));
        assert_eq!(configure(original.clone(), None, None, false, false, false).unwrap(), original);
        for grant in [false, true] {
            let preset = json!({"tools":{"allowSubagents":grant}});
            assert!(configure(preset, None, None, false, false, true).is_err());
        }
    }

    #[test]
    fn cell_and_host_tools_require_separate_explicit_inputs() {
        let original = json!({"other": 9});
        assert_eq!(configure(original.clone(), None, None, false, false, false).unwrap(), original);
        let configured = configure(original, Some("/opt/cpython"), Some("/opt/cell"), true, false, false).unwrap();
        assert_eq!(configured, json!({"other": 9, "cell": {"python": "/opt/cpython", "library": "/opt/cell"},
                                     "tools": {"allowShell": true}}));
        assert!(configure(json!({}), Some("/python"), None, false, false, false).is_err());
        assert!(configure(json!({}), None, Some("/lib"), false, false, false).is_err());
        assert!(configure(json!({}), Some("python"), Some("/lib"), false, false, false).is_err());
        assert!(configure(json!({}), Some("/python"), Some("/dir:."), false, false, false).is_err());
        assert!(configure(json!({"tools":{"allowEdit":false}}), None, None, false, true, false).is_err());
        assert!(configure(configured, Some("/python"), Some("/dir"), false, false, false).is_err());
    }

    #[test]
    fn a_fixture_without_permissions_has_answered_the_first_question() {
        assert_eq!(fixture_settings(json!({"other": 9})).unwrap(), json!({"other": 9, "tools": {}}));
        for answered in [json!({"tools": {"allowEdit": false}}), json!({"cell": {"program": ["true"]}})] {
            assert_eq!(fixture_settings(answered.clone()).unwrap(), answered);
        }
    }

    #[test]
    fn a_first_start_counts_only_if_every_step_worked() {
        use std::os::unix::fs::PermissionsExt;
        let dir = nix::unistd::mkdtemp(&std::env::temp_dir().join("first-XXXXXX")).unwrap();
        // A client that does this before the question, after the answer, at its end and at the shutdown.
        let run = |start: &str, answer: &str, end: &str, shutdown: &str| {
            let client = dir.join("client");
            std::fs::write(&client, format!(r#"#!/bin/sh
test "$1" = shutdown && {{ {shutdown}; exit 0; }}
{start}
printf 'Allow this? [y/N] '
read line
test "$line" = y || exit 7
file="$CODEDIVE_HOME/settings.json"
chmod 600 "$file"
{answer}
echo '{READY}'
read line
{end}
exit 0
"#)).unwrap();
            std::fs::set_permissions(&client, std::fs::Permissions::from_mode(0o700)).unwrap();
            first_start(client)
        };
        let save = |text: &str| format!("echo '{text}' > \"$file\"");
        let plain = r#"{"tools":{"allowShell":true,"allowEdit":true,"allowSubagents":false}}"#;
        let full = r#"{"tools":{"allowShell":true,"allowEdit":true,"allowSubagents":true},"cell":{"python":"/a/python3.11","library":"/b"}}"#;
        for text in [plain, full] {
            assert_eq!(run(":", &save(text), ":", ":"), Ok(serde_json::from_str(text).unwrap()));
        }
        let failed = "the first answer was not saved completely";
        for (step, reason) in [
            (run("exit 0", ":", ":", ":"), "the first start did not ask"),
            (run(":", "exit 0", ":", ":"), "no chat opened after the first answer"),
            (run(":", &save(full), "exit 9", ":"), "the first chat did not end properly"),
            (run(":", &save(full), ":", "exit 9"), "the shutdown after the first chat failed"),
            (run(":", ":", ":", ":"), failed),
            (run(":", "rm \"$file\"", ":", ":"), failed),
            (run(":", &save("{"), ":", ":"), failed),
            (run(":", &save(&full.replace("true}", "false}")), ":", ":"), failed),
            (run(":", &save(&plain.replace("false}", "true}")), ":", ":"), failed),
            (run(":", &save(&full.replace("true}", "false}").replace(r#","library":"/b""#, "")), ":", ":"), failed),
            (run(":", &save(&plain.replace(r#""allowEdit":true,"#, "")), ":", ":"), failed),
            (run(":", &format!("{}; chmod 644 \"$file\"", save(full)), ":", ":"), failed),
        ] { assert_eq!(step, Err(reason)); }
        let start = Instant::now();
        assert_eq!(run(":", &save(full), ":", "sleep 78"), Err("the shutdown after the first chat failed"));
        assert!(start.elapsed().as_secs() < 8);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn native_cell_marker_requires_the_configured_interpreter_and_argv_prefix() {
        let matches = |args: &str, exe: Option<&str>| {
            let words = args.split_whitespace().map(std::borrow::Cow::Borrowed).collect::<Vec<_>>();
            cell_process(&words, exe)
        };
        let args = "/python -P -s -B -X codedive-cell=3 -X codedive-bash=1";
        assert!(matches(args, Some("/python")));
        assert!(!matches(args, None));
        assert!(!matches(args, Some("/other")));
        assert!(!matches("/python -c echo -X codedive-cell=3", Some("/python")));
        assert!(!matches("/python -P -s -B -X codedive-cell=30", Some("/python")));
    }

    #[test]
    fn id_only_client_fails_a_path_resume() {
        use std::os::unix::fs::PermissionsExt;
        let mut p = Product::new("path", "http://127.0.0.1:1/v1", json!({}));
        p.binary = p.root.join("client");
        std::fs::write(&p.binary, r#"#!/bin/sh
test "$CODEDIVE_HOME" = "$4" && test "$CODEDIVE_STATE_DIR" = "$4" || exit 9
case "$3" in
  serve) touch "$2" ;;
  ui) test "$7" = --resume && test "$8" = sample33 || exit 3 ;;
esac
"#).unwrap();
        std::fs::set_permissions(&p.binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let file = p.agent.join("sessions/sample33.jsonl");
        assert!(p.resume("sample33").unwrap().exit(2.0).unwrap().success());
        assert_eq!(p.resume(file.to_str().unwrap()).unwrap().exit(2.0).unwrap().code(), Some(3));
    }

    #[test]
    fn a_request_worker_is_not_a_session_or_a_door() {
        let exe = binary();
        let classify = |args: &str| {
            let mut words = vec![exe.to_string_lossy()];
            words.extend(args.split_whitespace().map(std::borrow::Cow::Borrowed));
            role(&words)
        };
        assert_eq!(classify("--socket path ui state"), Role::Ui);
        assert_eq!(classify("__screen state"), Role::Ui);
        assert_eq!(classify("--socket path attach live42"), Role::Ui);
        assert_eq!(classify("--socket path attach rlm.repl"), Role::Ui);
        assert_eq!(classify("--socket path serve state --local 42"), Role::Door);
        assert_eq!(classify("--codedive-worker 1 2 3 serve state"), Role::Door);
        for worker in ["relay", "batch"] {
            assert_eq!(classify(&format!("--codedive-worker 1 2 3 {worker} state")), Role::Other);
        }
        assert_eq!(classify("worker state"), Role::Session);
        assert_eq!(classify("-m rlm.repl"), Role::Python);
    }

    #[test]
    fn listing_never_launches_a_replacement_and_attach_forwards_the_id() {
        use std::os::unix::fs::PermissionsExt;
        let mut p = Product::new("passive", "http://127.0.0.1:1/v1", json!({}));
        p.binary = p.root.join("client");
        std::fs::write(&p.binary, r#"#!/bin/sh
printf '%s\n' "$3" >> "$HOME"/invocations
test "$#" = 4 && test "$1" = --socket && test "$2" = "$HOME"/door.sock &&
    test "$3" = attach && test "$4" = live42
"#).unwrap();
        std::fs::set_permissions(&p.binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let invocations = p.root.join("invocations");
        assert!(p.list().is_empty() && !invocations.exists());
        assert!(p.attach("live42").unwrap().exit(3.0).unwrap().success());
        assert_eq!(std::fs::read_to_string(invocations).unwrap(), "attach\n");
    }

    #[test]
    fn invalid_interpreter_inputs_fail_before_installation() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        // Run the actual infallible fixture constructor in an isolated
        // test process. Never change the parent test suite's environment.
        if std::env::args().nth(1).as_deref() == Some("fixture-path") {
            let _product = Product::new("invalid", "http://127.0.0.1:1/v1", json!({}));
            return;
        }
        for variable in ["CODEDIVE_KIT_PYTHON", "CODEDIVE_KIT_LIBRARY"] {
            for malformed in [true, false] {
                let path = if malformed {
                    OsString::from_vec(b"/fixture-canary-\xff".to_vec())
                } else { OsString::from("/fixture-canary") };
                let output = Command::new(std::env::current_exe().unwrap())
                    .args(["fixture-path", "--exact", "prime::tests::invalid_interpreter_inputs_fail_before_installation"])
                    .env_remove("CODEDIVE_KIT_PYTHON").env_remove("CODEDIVE_KIT_LIBRARY")
                    .env(variable, path).env("CODEDIVE_BIN", "/no-client-in-this-test")
                    .output().unwrap();
                let diagnostic = String::from_utf8(output.stderr).unwrap();
                assert_eq!(output.status.code(), Some(2));
                assert!(diagnostic.contains(variable));
                assert!(!diagnostic.contains("fixture-canary") && !diagnostic.contains("panicked"));
                assert!(!String::from_utf8_lossy(&output.stdout).contains("fixture-canary"));
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_list_reply_cannot_supply_a_live_session() {
        use std::io::{BufRead, BufReader, Write};
        use std::os::unix::{net::UnixListener, process::CommandExt};
        use std::time::Duration;

        if std::env::args().nth(1).as_deref() == Some("serve") {
            let listener = UnixListener::bind("door.sock").unwrap();
            listener.set_nonblocking(true).unwrap();
            for failed in [false, true] {
                let end = Instant::now() + Duration::from_secs(5);
                let mut socket = loop {
                    match listener.accept() {
                        Ok((peer, _)) => break peer,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < end =>
                            std::thread::sleep(Duration::from_millis(2)),
                        Err(e) => panic!("fixture accept failed: {e}"),
                    }
                };
                socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut request = String::new();
                BufReader::new(&socket).read_line(&mut request).unwrap();
                assert_eq!(serde_json::from_str::<Value>(&request).unwrap()["op"], "list");
                let mut reply = json!({"pid": std::process::id(), "sessions": [{"activeSessionId": "live-test"}]});
                if failed {
                    reply["type"] = json!("error");
                    reply["message"] = json!("failed");
                }
                writeln!(socket, "{reply}").unwrap();
            }
            return;
        }
        let product = Product::new("failed-list", "http://127.0.0.1:1/v1", json!({}));
        let mut peer = Command::new(std::env::current_exe().unwrap()).arg0(binary())
            .args(["serve", "--exact", "prime::tests::failed_list_reply_cannot_supply_a_live_session"])
            .current_dir(&product.root).stdout(Stdio::null()).spawn().unwrap();
        let ready = until(3.0, || product.socket().exists());
        let listed = product.list();
        let failed = product.list();
        let status = peer.wait().unwrap();
        let _ = std::fs::remove_file(product.socket());
        assert!(ready && status.success());
        assert_eq!(listed, vec![json!({"activeSessionId": "live-test"})]);
        assert!(failed.is_empty(), "an explicit error reported a live session");
    }

    #[test]
    fn private_state_and_a_service_that_exits_without_a_socket() {
        use std::os::unix::fs::PermissionsExt;
        let mut product = Product::new("stub", "http://127.0.0.1:1/v1", json!({}));
        let root = product.root.clone();
        for path in [&root, &product.agent, &product.project] {
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o700);
        }
        let cache = product.agent.join("models/provider-model-catalog.v1.json");
        let value: Value = serde_json::from_slice(&std::fs::read(cache).unwrap()).unwrap();
        assert_eq!(value["payload"]["models"][0]["id"], "fake-1");
        product.binary = root.join("stub");
        std::fs::write(&product.binary, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&product.binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(product.new_chat().is_err());
        drop(product);
        assert!(!root.exists());
    }
}
