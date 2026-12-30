//! Raw timings and memory, one JSON line per sample. Run it on a quiet machine; it draws no conclusion.
use crate::checks::{pause, Trial};
use crate::prime::{kernel_like, open_saved, processes, with_role, Product, Role, ENTER, READY};
use crate::provider::{cell, say, Part};
use crate::term::Term;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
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
    let model = with_role(Role::Python).pop().ok_or("no Python process")?.pid;
    let mut command = kernel_like(model).map_err(|error| error.to_string())?;
    drop(chat);
    trial.product.shutdown()?;
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let start = Instant::now();
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let mut input = child.stdin.take().ok_or("no input")?;
    let mut events = BufReader::new(child.stdout.take().ok_or("no output")?).lines();
    let mut wait = |name: &str| -> Result<Instant, String> {
        loop {
            let line = events.next().ok_or("the kernel closed its output")?.map_err(|error| error.to_string())?;
            let at = Instant::now();
            if serde_json::from_str::<Value>(&line).is_ok_and(|event| event["event"] == name) {
                return Ok(at);
            }
        }
    };
    sample("kernel_ready", run, start, wait("ready")?);
    for name in ["kernel_first_cell", "kernel_second_cell"] {
        let sent = Instant::now();
        writeln!(input, "{}", json!({"type": "execute", "id": name, "code": "1 + 1"})).map_err(|error| error.to_string())?;
        sample(name, run, sent, wait("done")?);
    }
    drop(input);
    child.wait().map_err(|error| error.to_string())?;
    Ok(())
}

/// Two plain turns, one turn with a cell, a new client on the live session, and the memory of each role.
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

fn tail_of(index: usize) -> String {
    format!("tail-of-{index:03}-{:06}", (index * 7919) % 1_000_000)
}

/// A finished session file as the product writes it: a header line, a name, and ten short exchanges.
fn saved_session(product: &Product, index: usize) -> std::io::Result<()> {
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
    for turn in 0..10 {
        let answer = if turn == 9 { tail_of(index) } else { format!("answer {turn} of session {index}") };
        push("message", json!({"message": {"role": "user", "content": [{"type": "text", "text": format!("question {turn} of session {index}")}], "timestamp": 1_764_547_200_000_u64}}));
        push("message", json!({"message": {"role": "assistant", "content": [{"type": "text", "text": answer}], "api": "openai-completions", "provider": "parity", "model": "fake-1", "usage": usage, "stopReason": "stop", "timestamp": 1_764_547_200_000_u64}}));
    }
    let folder = product.agent.join("sessions");
    std::fs::create_dir_all(&folder)?;
    std::fs::write(folder.join(format!("{id}.jsonl")), lines.iter().map(|line| format!("{line}\n")).collect::<String>())
}
