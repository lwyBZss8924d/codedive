//! Raw timings and memory, one JSON line per sample. Run it on a quiet machine; it draws no conclusion.
use crate::checks::{pause, Trial};
use crate::prime::{kernel_like, open_saved, processes, with_role, Product, Role, ENTER, READY};
use crate::provider::{cell, say, Part};
use crate::term::Term;
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::os::unix::{net::UnixStream, process::CommandExt};
use std::time::Duration;
use std::process::Stdio;
use std::sync::{Arc, Barrier};
use std::time::Instant;

const CLIENTS: usize = 4;
/// Seconds until the background work of a start or a turn is over (the state snapshot waits 1.5 s).
const SETTLE: f64 = 3.0;

fn sample(what: &str, run: usize, from: Instant, to: Instant) {
    println!("{}", json!({"measure": what, "run": run, "ns": (to - from).as_nanos() as u64}));
}

/// `each` is the number of saved sessions that every one of the four clients opens.
pub fn run(repeats: usize, each: usize) {
    for run in 0..repeats {
        for (name, result) in [("kernel", kernel(run)), ("turn", turn(run)), ("clients", clients(run, each))] {
            if let Err(error) = result {
                println!("{}", json!({"measure": name, "run": run, "error": error}));
            }
        }
    }
}

/// Start a Python kernel as the product does, and run two small cells.
fn kernel(run: usize) -> Result<(), String> {
    let trial = Trial::new("measure-kernel", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.cell(&mut chat, "warm", "print('WARM')")?;
    let workers = with_role(Role::Python);
    let [worker] = workers.as_slice() else { return Err("expected one live Python process".into()); };
    let model = worker.pid;
    let mut command = kernel_like(model).map_err(|error| error.to_string())?;
    drop(chat);
    if !trial.product.shutdown()?.status.success() { return Err("warm kernel shutdown failed".into()); }
    let times = exchange(&mut command, Duration::from_secs(10)).map_err(|e| e.to_string())?;
    drop(trial);
    if let Some(failure) = crate::common::take_failure() { return Err(failure); }
    for (name, start, end) in times { sample(name, run, start, end); }
    Ok(())
}

type Timing = (&'static str, Instant, Instant);

/// One monotonic deadline per phase. Never publish samples from a failed process.
fn exchange(command: &mut std::process::Command, limit: Duration) -> io::Result<Vec<Timing>> {
    use std::io::{Error, ErrorKind};
    let (mut control, peer) = UnixStream::pair()?;
    control.set_nonblocking(true)?;
    command.process_group(0).stderr(Stdio::null());
    #[cfg(not(feature = "codedive"))]
    {
        use std::os::fd::OwnedFd;
        command.stdin(OwnedFd::from(peer.try_clone()?)).stdout(OwnedFd::from(peer));
    }
    #[cfg(feature = "codedive")]
    {
        use std::os::fd::AsRawFd;
        command.stdin(Stdio::null()).stdout(Stdio::null());
        let fd = peer.as_raw_fd();
        // The parent endpoint was allocated first. Only async-signal-safe calls in the child.
        unsafe {
            command.pre_exec(move || {
                if fd == 3 {
                    nix::fcntl::fcntl(fd, nix::fcntl::FcntlArg::F_SETFD(nix::fcntl::FdFlag::empty()))?;
                } else {
                    nix::unistd::dup2(fd, 3)?;
                }
                Ok(())
            });
        }
    }
    let start = Instant::now();
    let mut child = command.spawn()?;
    #[cfg(feature = "codedive")]
    drop(peer);
    // Command retains copies of any stdio handles across spawn.
    command.stdin(Stdio::null()).stdout(Stdio::null());
    let result = (|| {
        let mut samples = Vec::new();
        let mut pending = Vec::new();
        let mut total = 0;
        let mut buf = [0; 8192];
        let mut exit = None;
        let mut pipe_deadline = None;
        for phase in ["kernel_ready", "kernel_first_cell", "kernel_second_cell", "kernel_exit"] {
            let ready = phase == "kernel_ready";
            let closing = phase == "kernel_exit";
            let from = if ready { start } else { Instant::now() };
            let mut deadline = from + limit;
            if !closing && (!pending.is_empty() || exit.is_some()) {
                return Err(Error::other(format!("premature output or exit before {phase}")));
            }
            let mut request = Vec::new();
            if closing {
                control.shutdown(std::net::Shutdown::Write)?;
            } else if !ready {
                writeln!(request, "{}", json!({"type":"execute","id":phase,"code":"1 + 1"}))?;
            }
            let mut out = request.as_slice();
            let mut correct = false;
            loop {
                if exit.is_none() {
                    exit = child.try_wait()?;
                    if exit.is_some() { pipe_deadline = Some(Instant::now() + crate::common::PIPE_GRACE); }
                }
                if let Some(end) = pipe_deadline { deadline = deadline.min(end); }
                if Instant::now() >= deadline {
                    let why = if exit.is_some() { "inherited output pipe still open" } else { "timed out" };
                    return Err(Error::new(ErrorKind::TimedOut, format!("{phase}: {why}")));
                }
                if !out.is_empty() {
                    match control.write(out) {
                        Ok(0) => return Err(ErrorKind::WriteZero.into()),
                        Ok(n) => out = &out[n..],
                        Err(e) if e.kind() == ErrorKind::WouldBlock => pause(0.001),
                        Err(e) => return Err(e),
                    }
                    continue;
                }
                if let Some(end) = pending.iter().position(|b| *b == b'\n') {
                    let event: Value = serde_json::from_slice(&pending[..end])?;
                    pending.drain(..=end);
                    match event["event"].as_str() {
                        Some("ready") if ready && event["protocol"] == 3 => {}
                        Some("result") if !ready && !closing && event["id"] == phase => {
                            correct = event["text"] == "2";
                            continue;
                        }
                        Some("done") if correct && event["id"] == phase && event["status"] == "ok" => {}
                        _ => return Err(Error::other(format!("unexpected event during {phase}"))),
                    }
                    samples.push((phase, from, Instant::now()));
                    break;
                }
                match control.read(&mut buf) {
                    Ok(0) if !closing || !pending.is_empty() => return Err(ErrorKind::UnexpectedEof.into()),
                    Ok(0) => match exit {
                        Some(status) if status.success() => return Ok(samples),
                        Some(status) => return Err(Error::other(format!("kernel exited with {status}"))),
                        None => pause(0.001),
                    },
                    Ok(n) => {
                        total += n;
                        if total > 8 * 1024 * 1024 { return Err(Error::other("excessive kernel output")); }
                        pending.extend_from_slice(&buf[..n]);
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => pause(0.001),
                    Err(e) => return Err(e),
                }
            }
        }
        Err(Error::other("missing kernel exit"))
    })();
    if result.is_err() { crate::common::terminate(&mut child); }
    result
}

fn turn(run: usize) -> Result<(), String> {
    let trial = Trial::new("measure-turn", json!({}));
    let mut chat = trial.product.new_chat()?;
    pause(SETTLE);
    memory("ready", run);
    for which in ["first", "second"] {
        trial.provider.on(which, vec![say("streamed "), Part::Sleep(300), say(&format!("last-{which}"))]);
        let pressed = trial.submit(&mut chat, which, ENTER)?;
        let shown = chat.see(20.0, &format!("streamed last-{which}"))?;
        let request = trial.after(which, 0)?;
        sample(&format!("{which}_prompt_to_provider"), run, pressed, request.at);
        sample(&format!("{which}_last_text_to_screen"), run, *request.sent.get(2).ok_or("missing final send")?, shown);
        pause(SETTLE);
        if which == "first" {
            memory("after_one_turn", run);
        }
    }
    trial.provider.on("tool", vec![cell("print('CELL')")]);
    trial.provider.on("CELL", vec![say("tool-over")]);
    trial.submit(&mut chat, "tool", ENTER)?;
    chat.see(60.0, "tool-over")?;
    let (asked, back) = (trial.after("tool", 0)?, trial.after("tool", 1)?);
    sample("cell_call_to_result_at_provider", run, *asked.sent.first().ok_or("missing cell send")?, back.at);
    pause(SETTLE);
    memory("after_a_turn_with_a_cell", run);
    let session = trial.session()?;
    drop(chat);
    let again = trial.product.attach(&session)?;
    let shown = again.see(30.0, "tool-over")?;
    sample("reattach", run, again.started, shown);
    Ok(())
}

/// Resident and proportional memory, summed over the processes of each role.
fn memory(moment: &str, run: usize) {
    for (role, name) in [(Role::Ui, "client"), (Role::Door, "supervisor"), (Role::Session, "worker"), (Role::Python, "kernel")] {
        let members = with_role(role);
        let total = |field: &str| -> u64 {
            members.iter().filter_map(|process| {
                let text = std::fs::read_to_string(format!("/proc/{}/smaps_rollup", process.pid)).ok()?;
                text.lines().find_map(|line| line.strip_prefix(field)?.split_whitespace().next()?.parse::<u64>().ok())
            }).sum()
        };
        println!("{}", json!({"measure": "memory", "run": run, "moment": moment, "role": name, "processes": members.len(), "rss_kib": total("Rss:"), "pss_kib": total("Pss:")}));
    }
}

/// Four clients open different known sessions from one barrier and check the last line of each one.
fn clients(run: usize, each: usize) -> Result<(), String> {
    let trial = Trial::new("measure-clients", json!({}));
    for index in 0..CLIENTS * each {
        saved_session(&trial.product, index).map_err(|error| error.to_string())?;
    }
    let mut terms: Vec<Term> = (0..CLIENTS).map(|_| trial.product.chat(&[])).collect::<Result<_, _>>()?;
    for term in &mut terms {
        term.see(30.0, READY)?;
    }
    let barrier = Arc::new(Barrier::new(CLIENTS + 1));
    let workers: Vec<_> = terms.into_iter().enumerate().map(|(client, mut term)| {
        let barrier = Arc::clone(&barrier);
        std::thread::spawn(move || -> Result<(Instant, usize, Term), String> {
            barrier.wait();
            let mut wrong = 0;
            for index in (client * each)..((client + 1) * each) {
                open_saved(&mut term, &name_of(index), &tail_of(index))?;
                // Any other session's last line on this screen is a wrong answer.
                let text = term.text();
                wrong += (0..CLIENTS * each).filter(|other| *other != index && text.contains(&tail_of(*other))).count();
            }
            Ok((Instant::now(), wrong, term))
        })
    }).collect();
    barrier.wait();
    let start = Instant::now();
    let ends: Vec<_> = workers.into_iter().map(|worker| worker.join().unwrap_or(Err("a client thread failed".into()))).collect();
    let ends = ends.into_iter().collect::<Result<Vec<_>, String>>()?;
    let wrong: usize = ends.iter().map(|(_, wrong, _)| wrong).sum();
    let end = ends.iter().map(|(end, ..)| *end).max().ok_or("no client")?;
    println!("{}", json!({"measure": "four_clients_open_sessions", "run": run, "ns": (end - start).as_nanos() as u64, "opened": CLIENTS * each, "wrong": wrong, "processes": processes().len()}));
    memory("all_sessions_open", run);
    Ok(())
}

fn name_of(index: usize) -> String {
    format!("saved k{index:03}x")
}

pub(crate) fn tail_of(index: usize) -> String {
    format!("tail-of-{index:03}-{:06}", (index * 7919) % 1_000_000)
}

/// A finished session file as the product writes it: a header line, a name, and ten short exchanges.
fn saved_session(product: &Product, index: usize) -> std::io::Result<()> {
    fixture(product, index, 10, false).map(drop)
}

pub(crate) fn fixture(product: &Product, index: usize, turns: usize, unknown: bool) -> std::io::Result<std::path::PathBuf> {
    let id = format!("01a00000-{index:04x}-7000-8000-000000000000");
    let time = |row: usize| format!("2026-12-01T{:02}:{:02}:00.000Z", index / 60, (index + row) % 60);
    let mut lines = vec![json!({"type": "session", "version": 3, "id": id, "timestamp": time(0), "cwd": product.project, "rlmDepth": 0})];
    let mut parent = Value::Null;
    let mut push = |kind: &str, fields: Value| {
        let row = lines.len();
        let mut line = json!({"type": kind, "id": format!("{row:08x}"), "parentId": parent, "timestamp": time(row)});
        for (key, value) in fields.as_object().into_iter().flatten() {
            line[key] = value.clone();
        }
        parent = line["id"].clone();
        lines.push(line);
    };
    push("model_change", json!({"provider": "parity", "modelId": "fake-1"}));
    push("session_info", json!({"name": name_of(index)}));
    let usage = json!({"input": 100, "output": 10, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 110, "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}});
    for turn in 0..turns {
        if unknown && turn == 1 { push("future_record", json!({"opaque":"keep me"})); }
        let answer = if turn + 1 == turns { tail_of(index) } else { format!("answer {turn} of session {index}") };
        push("message", json!({"message": {"role": "user", "content": [{"type": "text", "text": format!("question {turn} of session {index}")}], "timestamp": 1_764_547_200_000_u64}}));
        push("message", json!({"message": {"role": "assistant", "content": [{"type": "text", "text": answer}], "api": "openai-completions", "provider": "parity", "model": "fake-1", "usage": usage, "stopReason": "stop", "timestamp": 1_764_547_200_000_u64}}));
    }
    let folder = product.agent.join("sessions");
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    std::fs::DirBuilder::new().mode(0o700).recursive(true).create(&folder)?;
    let file = folder.join(format!("{id}.jsonl"));
    let mut stream = std::fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(&file)?;
    for row in lines { writeln!(stream, "{row}")?; }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn mock(body: &str) -> Command {
        let mut cmd = Command::new("sh");
        let redirect = if cfg!(feature = "codedive") { "exec <&3 >&3\n" } else { "" };
        cmd.arg("-c").arg(format!("{redirect}{body}"));
        cmd
    }

    const RESPONSES: &str = r#"
        echo '{"event":"ready","protocol":3}'
        for id in kernel_first_cell kernel_second_cell; do
            read -r request || exit 3
            printf '{"event":"result","id":"%s","text":"2"}\n' "$id"
            printf '{"event":"done","id":"%s","status":"ok"}\n' "$id"
        done
        read -r unexpected && exit 4
    "#;

    #[test]
    fn kernel_samples_require_both_matching_replies_and_clean_exit() {
        let run = |text: &str| exchange(&mut mock(text), Duration::from_secs(2));
        let good = format!("{RESPONSES}\nexit 0");
        assert_eq!(run(&good).unwrap().len(), 3);
        for bad in [
            good.replace("\"ok\"", "\"error\""),
            good.replace("\"2\"", "\"3\""),
            good.replace("kernel_second_cell", "kernel_first_cell"),
            good.replace("exit 0", "exit 2"),
            good.replace("\"protocol\":3", "\"protocol\":2"),
        ] { assert!(run(&bad).is_err()); }
    }

    #[test]
    fn silent_partial_and_stuck_shutdown_are_bounded() {
        for setup in ["", "printf '{'", "echo '{\"event\":\"ready\",\"protocol\":3}'", RESPONSES] {
            let mut cmd = mock(&format!("{setup}\nexec sleep 10"));
            let start = Instant::now();
            let error = exchange(&mut cmd, Duration::from_millis(180)).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut, "{error}");
            assert!(start.elapsed() < Duration::from_secs(2));
        }
    }

    #[test]
    fn detached_kernel_output_cannot_extend_shutdown() {
        let mut cmd = mock(&format!("{RESPONSES}\nsleep 0.5 & exit 0"));
        let error = exchange(&mut cmd, Duration::from_secs(3)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(error.to_string().contains("inherited output"));
    }
}
