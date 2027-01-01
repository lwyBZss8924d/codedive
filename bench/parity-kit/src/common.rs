//! Trial-owned files, child commands and Linux process observations for both products.
use crate::prime::{role, Product};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const CATALOG_URL: &str = "https://raw.githubusercontent.com/PrimeIntellect-ai/prime-agent-catalog/main/models/catalog.v1.json";
#[derive(Clone, Debug, PartialEq)]
pub enum Role {
    /// The client that the user sees.
    Ui,
    /// Accepts new clients.
    Door,
    /// Runs one session.
    Session,
    /// Runs the model's Python.
    Python,
    Other,
}

#[derive(Clone, Debug)]
pub struct Proc {
    pub pid: i32,
    pub role: Role,
    pub command: String,
}

fn prefix() -> PathBuf {
    std::env::temp_dir().join(format!("parity-{}-", std::process::id()))
}

pub fn installation(name: &str, provider: &str, settings: Value, catalog: Option<String>) -> (PathBuf, PathBuf, PathBuf) {
    use std::os::unix::fs::DirBuilderExt;
    let template = format!("{}{name}-XXXXXX", prefix().display());
    let root = nix::unistd::mkdtemp(Path::new(&template)).expect("private installation");
    let (agent, project) = (root.join("agent"), root.join("project"));
    for folder in [&agent, &project] {
        std::fs::DirBuilder::new().mode(0o700).create(folder).expect("create the product's folders");
    }
    let mut all = json!({"onboardingShown": true, "agentTraces": {"enabled": false}, "defaultProvider": "parity", "defaultModel": "fake-1"});
    for (key, value) in settings.as_object().into_iter().flatten() {
        all[key] = value.clone();
    }
    let model = |id: &str| json!({"id": id, "name": id, "contextWindow": 200_000, "maxTokens": 8_000});
    let models = json!({"providers": {"parity": {"baseUrl": provider, "apiKey": "sk-fake-parity", "api": "openai-completions", "models": [model("fake-1"), model("fake-2")]}}});
    std::fs::write(agent.join("settings.json"), all.to_string()).expect("write the settings");
    std::fs::write(agent.join("models.json"), models.to_string()).expect("write the provider");
    if let Some(list) = catalog {
        let now = std::time::UNIX_EPOCH.elapsed().expect("a clock").as_millis();
        std::fs::create_dir_all(agent.join("models")).expect("create the folder of the saved list");
        std::fs::write(agent.join("models/provider-model-catalog.v1.json"), format!(r#"{{"url":"{CATALOG_URL}","scope":"public","fetchedAt":{now},"payload":{list}}}"#)).expect("save the list");
    }
    (root, agent, project)
}

pub fn traced(plain: Command, path: &Path) -> Command {
    let mut command = Command::new("strace");
    command.args(["-A", "-f", "-qq", "-y", "-e", "trace=connect,sendto,sendmsg,fsync,fdatasync", "-o"]).arg(path)
        .arg(plain.get_program()).args(plain.get_args()).current_dir(plain.get_current_dir().unwrap()).env_clear()
        .envs(plain.get_envs().filter_map(|(name, value)| Some((name, value?))));
    command
}

// One CLI check runs at a time. Include failures from shutdown in Drop in its verdict.
pub const PIPE_GRACE: Duration = Duration::from_millis(100);
static FAILED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
pub fn take_failure() -> Option<String> { FAILED.lock().unwrap().take() }

pub(crate) fn capture(mut command: Command, mut input: &[u8], limit: Duration) -> std::io::Result<Output> {
    use nix::fcntl::{fcntl, FcntlArg::F_SETFL, OFlag};
    use std::io::{Error, ErrorKind, Read, Write};
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    let mut deadline = Instant::now() + limit;
    let mut child = command.process_group(0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let result = (|| {
        let mut writer = child.stdin.take().filter(|_| !input.is_empty());
        let mut out = child.stdout.take().ok_or(Error::other("no stdout"))?;
        let mut err = child.stderr.take().ok_or(Error::other("no stderr"))?;
        for fd in [out.as_raw_fd(), err.as_raw_fd()].into_iter().chain(writer.as_ref().map(AsRawFd::as_raw_fd)) {
            fcntl(fd, F_SETFL(OFlag::O_NONBLOCK))?;
        }
        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let mut status = None;
        let mut buf = [0; 32768];
        loop {
            if status.is_none() {
                status = child.try_wait()?;
                if status.is_some() { deadline = deadline.min(Instant::now() + PIPE_GRACE); }
            }
            if Instant::now() >= deadline {
                let why = if status.is_some() { "inherited output pipe still open" } else { "command timed out" };
                return Err(Error::new(ErrorKind::TimedOut, why));
            }
            let mut idle = true;
            let mut eof = true;
            for (pipe, bytes) in [(&mut out as &mut dyn Read, &mut stdout), (&mut err, &mut stderr)] {
                match pipe.read(&mut buf) {
                    Ok(0) => continue,
                    Ok(n) => {
                        if bytes.len() + n > 8 * 1024 * 1024 { return Err(Error::other("excessive command output")); }
                        bytes.extend_from_slice(&buf[..n]);
                        idle = false;
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(e) => return Err(e),
                }
                eof = false;
            }
            if let Some(stdin) = &mut writer {
                match stdin.write(input) {
                    Ok(n) => { input = &input[n..]; idle = false; }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                    Err(e) => return Err(e),
                }
                if input.is_empty() { writer = None; }
            }
            if let Some(status) = status {
                if eof && input.is_empty() { return Ok(Output { status, stdout, stderr }); }
            }
            if idle { std::thread::sleep(Duration::from_millis(2)); }
        }
    })();
    if result.is_err() {
        terminate(&mut child);
    }
    result
}

pub fn terminate(child: &mut std::process::Child) {
    let _ = nix::sys::signal::killpg(nix::unistd::Pid::from_raw(child.id() as i32), nix::sys::signal::Signal::SIGKILL);
    let _ = child.kill();
    if !until(1.0, || child.try_wait().ok().flatten().is_some()) {
        FAILED.lock().unwrap().get_or_insert("could not reap timed-out command".into());
    }
}

impl Product {
    pub fn run(&self, arguments: &[&str], input: Option<&str>) -> Result<Output, String> {
        let limit = if arguments.first() == Some(&"-p") { 60 } else { 5 };
        capture(self.command(arguments), input.unwrap_or_default().as_bytes(), Duration::from_secs(limit))
            .map_err(|e| {
                let error = format!("{}: {e}", arguments.first().unwrap_or(&"command"));
                FAILED.lock().unwrap().get_or_insert(error.clone());
                reap(0.08);
                error
            })
    }

    pub fn print(&self, prompt: &str, more: &[&str], input: Option<&str>) -> Result<Output, String> {
        self.run(&[&["-p", prompt], more].concat(), input)
    }
}

/// The command that starts another Python kernel exactly as the live one with this pid was started, but owned by us.
pub fn kernel_like(pid: i32) -> std::io::Result<Command> {
    let words = |name: &str| -> std::io::Result<Vec<String>> {
        let bytes = std::fs::read(format!("/proc/{pid}/{name}"))?;
        Ok(bytes.split(|byte| *byte == 0).filter(|word| !word.is_empty()).map(|word| String::from_utf8_lossy(word).into()).collect())
    };
    let (arguments, variables) = (words("cmdline")?, words("environ")?);
    let mut command = Command::new(arguments.first().ok_or(std::io::ErrorKind::NotFound)?);
    command.args(&arguments[1..]).current_dir(std::fs::read_link(format!("/proc/{pid}/cwd"))?);
    command.env_clear().envs(variables.iter().filter_map(|pair| pair.split_once('=')));
    // The kernel leaves when this process is gone.
    command.envs([("PRIME_AGENT_KERNEL_OWNER_PID", std::process::id().to_string())]);
    Ok(command)
}

/// Every live process of the machine except this one. Zombies do not count.
pub fn processes() -> Vec<Proc> {
    let pids = std::fs::read_dir("/proc").expect("read /proc").flatten().filter_map(|entry| entry.file_name().to_str()?.parse().ok());
    pids.filter(|pid| *pid != std::process::id() as i32).filter_map(process).collect()
}

pub fn process(pid: i32) -> Option<Proc> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let state = stat.rsplit_once(')')?.1.split_whitespace().next()?;
    let line = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let words: Vec<_> = line.split(|byte| *byte == 0).map(String::from_utf8_lossy).collect();
    if state == "Z" || line.is_empty() {
        return None;
    }
    let role = if owned(pid) { role(&words) } else { Role::Other };
    Some(Proc { pid, role, command: words.join(" ").trim().into() })
}

// An argument or working directory can point at a trial from an unrelated process.
fn owned(mut pid: i32) -> bool {
    let kit = std::process::id() as i32;
    while pid > 1 && pid != kit {
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { return false; };
        let Some(parent) = stat.rsplit_once(')').and_then(|(_, rest)| rest.split_whitespace().nth(1))
            .and_then(|word| word.parse::<i32>().ok()) else { return false; };
        if parent == kit { return true; }
        pid = parent;
    }
    false
}

fn reap(_limit: f64) {
    // The CLI runs one installation at a time. Detached workers reparent to it.
    #[cfg(target_os = "linux")]
    if nix::sys::prctl::get_child_subreaper() == Ok(true) {
        use nix::sys::wait::{waitpid, WaitPidFlag, WaitStatus};
        let empty = until(_limit, || {
            for _ in 0..256 {
                match waitpid(None, Some(WaitPidFlag::WNOHANG)) {
                    Err(nix::errno::Errno::ECHILD) => return true,
                    Ok(WaitStatus::StillAlive) | Err(_) => break,
                    _ => continue,
                }
            }
            for proc in processes() { kill(proc.pid); }
            false
        });
        if !empty { FAILED.lock().unwrap().get_or_insert("a trial process survived teardown".into()); }
    }
}

pub fn cleanup(root: &Path) {
    reap(2.0);
    let _ = std::fs::remove_dir_all(root);
}

pub fn with_role(role: Role) -> Vec<Proc> {
    processes().into_iter().filter(|process| process.role == role).collect()
}

pub fn alive(pid: i32) -> bool {
    process(pid).is_some()
}

pub fn signal_owned(pid: i32, signal: nix::sys::signal::Signal) -> bool {
    owned(pid) && nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), signal).is_ok()
}

pub fn kill(pid: i32) {
    signal_owned(pid, nix::sys::signal::Signal::SIGKILL);
}

/// Poll `done` every 10 ms. False when the time ran out.
pub fn until(seconds: f64, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs_f64(seconds);
    while !done() {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}

#[test]
fn command_deadline_covers_unread_input_and_inherited_output() {
    let shell = |script: &str| {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", script]);
        cmd
    };
    let input = vec![b'x'; 512 * 1024];
    let result = capture(shell("cat; echo done >&2"), &input, Duration::from_secs(5)).unwrap();
    assert_eq!(result.stdout, input);
    assert_eq!(result.stderr, b"done\n");
    for script in ["sleep 78 2>/dev/null &", "sleep 15 >/dev/null &", "sleep 15"] {
        let start = Instant::now();
        let data = if script.ends_with('&') { &[][..] } else { &input };
        let err = capture(shell(script), data, Duration::from_millis(500)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}

#[test]
fn short_lived_inherited_writers_fail_even_with_a_long_outer_budget() {
    for script in ["sleep 0.5 2>/dev/null &", "sleep 0.5 >/dev/null &"] {
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        let error = capture(command, &[], Duration::from_secs(3)).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
        assert_eq!(error.to_string(), "inherited output pipe still open");
    }
}
