//! Codedive's notebook UI and local model service.
pub use crate::common::*;
use crate::term::Term;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::{atomic::{AtomicUsize, Ordering}, Mutex};
use std::time::Instant;

pub const PRODUCT: &str = "codedive";
pub const ECHOES_PROMPT_IN_NEW_LINES: bool = false;
pub const READY: &str = "ready>";
pub const ENTER: &[u8] = b"\r";
pub const FOLLOW_UP: &[u8] = b"\x1b[13;3u"; // Alt+Enter, unsupported by the notebook
pub const STOP: &[u8] = b":cancel ";
pub const QUIT: &[u8] = b"\x04";

pub struct Product {
    pub root: PathBuf,
    pub agent: PathBuf,
    pub project: PathBuf,
    binary: PathBuf,
    port: String,
    daemon: Mutex<Option<Child>>,
    request: AtomicUsize,
}

fn binary() -> PathBuf {
    let path = std::env::var_os("CODEDIVE_BIN").map(PathBuf::from)
        .or_else(|| std::env::var_os("CODEDIVE_PACKAGE_DIR").map(|dir| Path::new(&dir).join("codedive")));
    path.map(|p| std::path::absolute(&p).unwrap_or(p)).unwrap_or_else(|| "codedive".into())
}

impl Product {
    pub fn new(name: &str, provider: &str, settings: Value) -> Self {
        let models = ["fake-1", "fake-2"].map(|id| json!({
            "provider": "parity", "id": id, "contextWindow": 200_000, "maxTokens": 8000
        }));
        let catalog = json!({"schemaVersion": 1, "models": models}).to_string();
        let (root, agent, project) = installation(name, provider, settings, Some(catalog));
        let port = provider.strip_prefix("http://127.0.0.1:").and_then(|s| s.strip_suffix("/v1"))
            .and_then(|s| s.parse::<u16>().ok()).unwrap_or(0).to_string();
        Self { root, agent, project, binary: binary(), port, daemon: Mutex::new(None), request: AtomicUsize::new(0) }
    }

    fn socket(&self) -> PathBuf { self.root.join("door.sock") }

    pub fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(&self.binary);
        cmd.current_dir(&self.project).env_clear();
        for name in ["PATH", "NODE_EXTRA_CA_CERTS"] {
            if let Some(value) = std::env::var_os(name) { cmd.envs([(name, value)]); }
        }
        cmd.envs([("HOME", &self.root), ("TMPDIR", &self.root), ("CODEDIVE_STATE_DIR", &self.agent), ("CODEDIVE_HOME", &self.agent)])
            .envs([("DO_NOT_TRACK", "1"), ("PI_OFFLINE", "1"), ("TERM", "xterm-ghostty")]);
        match args {
            ["-p", ..] | ["--version" | "--help" | "help", ..] => { cmd.args(args); }
            _ => {
                cmd.arg("--socket").arg(self.socket());
                match args {
                    [] | ["--resume", _] => {
                        cmd.arg("ui").arg(&self.agent).args(["--sync", "--catalog"]).args(args);
                    }
                    ["shutdown"] => { cmd.arg("shutdown").arg(&self.agent); }
                    ["serve"] => { cmd.arg("serve").arg(&self.agent).args(["--local", &self.port, "--model", "fake-1"]); }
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

    pub fn attach(&self, session: &str) -> Result<Term, String> { self.resume(session) }

    pub fn prompt(&self, text: &str) -> String {
        let id = self.request.fetch_add(1, Ordering::Relaxed) + 1;
        format!(":ask p{id} {text}")
    }

    pub fn stop_turn(&self, term: &mut Term) {
        term.send(STOP);
        term.send(format!("p{}\r", self.request.load(Ordering::Relaxed)).as_bytes());
    }

    // The saved roster from `agents` cannot establish that a session is live.
    pub fn list(&self) -> Vec<Value> {
        let Ok(output) = self.run(&["list", "--json"], None) else { return vec![]; };
        if !output.status.success() { return vec![]; }
        let list: Value = serde_json::from_slice(&output.stdout).unwrap_or_default();
        list.as_array().or(list["sessions"].as_array()).cloned().unwrap_or_default()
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
        for (dir, ext) in [(self.agent.clone(), "rlm"), (self.agent.join("sessions"), "jsonl")] {
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let file = entry.path();
                if file.extension().is_some_and(|e| e == ext) { files.push(file); }
            }
        }
        files.sort_by_key(|p| (p.metadata().and_then(|m| m.modified()).ok(), p.clone()));
        files
    }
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

pub fn interrupted(text: &str) -> bool {
    text.lines().any(|line| line.starts_with("model p") && line.ends_with(" interrupted"))
}

pub fn status_row(before: &str, screen: &str) -> Option<usize> {
    let first = before.lines().zip(screen.lines()).take_while(|(a, b)| a.trim() == b.trim()).count();
    (screen.lines().nth(first)?.trim() == "model p1 complete").then_some(first)
}

pub fn open_saved(term: &mut Term, name: &str, last_line: &str) -> Result<Instant, String> {
    term.send(b"\x1b[D");
    term.see(10.0, "Sessions (")?;
    term.send(name.as_bytes());
    term.see(10.0, &format!("> {name}"))?;
    term.send(ENTER);
    term.see(10.0, last_line)
}

pub fn role(words: &[std::borrow::Cow<'_, str>]) -> Role {
    if words.iter().any(|w| w == "rlm.repl") { return Role::Python; }
    if Path::new(&*words[0]).file_name() != binary().file_name() { return Role::Other; }
    let arg = |n: usize| words.get(n).map(|s| s.as_ref());
    match arg(if arg(1) == Some("--socket") { 3 } else { 1 }) {
        Some("serve" | "serve-command" | "serve-relay") => Role::Door,
        Some("--codedive-worker") if arg(5) == Some("serve") => Role::Door,
        // A relay or batch worker owns one request, never the durable session.
        Some("--codedive-worker") if arg(5) == Some("session") => Role::Session,
        Some("worker") => Role::Session,
        Some("ui" | "attach" | "-p") => Role::Ui,
        _ => Role::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let file = p.agent.join("sample33.rlm");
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
        assert_eq!(classify("--socket path serve state --local 42"), Role::Door);
        assert_eq!(classify("--codedive-worker 1 2 3 serve state"), Role::Door);
        for worker in ["relay", "batch"] {
            assert_eq!(classify(&format!("--codedive-worker 1 2 3 {worker} state")), Role::Other);
        }
        assert_eq!(classify("worker state"), Role::Session);
        assert_eq!(classify("-m rlm.repl"), Role::Python);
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
