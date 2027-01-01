//! Optional Codedive diagnostics for direct shell calls, separate from the shared matrix.
use crate::checks::{pause, Trial};
use crate::prime::{alive, processes, until, with_role, Role, ENTER, PRODUCT, QUIT, READY};
use crate::provider::{say, Part};
use crate::term::Term;
use serde_json::{json, Value};
use std::time::Instant;

type Seen = Result<(bool, String, Value), String>;
const ROWS: &[(&str, &str, fn() -> Seen)] = &[
    ("6", "The stop key ends a command that the turn waits for and leaves a background job alone; the next prompt works", row6),
    ("16", "1 MB of output comes back as at most 65,536 characters and a note, with its head and its tail", row16),
    ("19", "Exit code 3, both streams in the output, and no shell state in the next call", row19),
    ("20", "A background job returns at once with its handle, and a later poll has its exit code and output", row20),
    ("21", "The shell and its child are both dead within 6 s", row21),
    ("43", "The command runs on and the next request arrives with no client open", row43),
    ("51", "15 s after a shutdown with a job running, no process of the product and no job is alive", row51),
    ("66", "A full turn with a command makes no connection that leaves the machine", row66),
];

pub fn run(names: &[String]) {
    if std::env::var("CODEDIVE_KIT_SHELL").as_deref() != Ok("1") ||
        names.iter().any(|name| !ROWS.iter().any(|r| r.0 == name)) {
        eprintln!("direct requires CODEDIVE_KIT_SHELL=1 and registered direct row IDs");
        std::process::exit(2);
    }
    for (row, expected, check) in ROWS {
        if !names.is_empty() && !names.iter().any(|name| name == row) { continue; }
        let start = Instant::now();
        let result = check();
        let (verdict, observed, evidence) = match crate::common::take_failure().map_or(result, Err) {
            Ok((good, observed, evidence)) => (if good { "PASS" } else { "DIFFERS" }, observed, evidence),
            Err(error) => ("DIFFERS", error, Value::Null),
        };
        println!("{}", json!({"row": row, "form": "direct tool", "product": PRODUCT, "verdict": verdict, "observed": observed, "expected": expected,
            "evidence": evidence, "seconds": start.elapsed().as_secs_f64()}));
    }
}

fn trial(name: &str) -> Trial {
    Trial::new(name, json!({}))
}

/// A prompt that the model answers with one call. Returns what the model got back, and after how many milliseconds.
fn call(trial: &Trial, chat: &mut Term, prompt: &str, tool: &str, arguments: Value) -> Result<(Value, i64), String> {
    trial.provider.on(prompt, vec![Part::Tool(tool.into(), arguments)]);
    trial.provider.on("", vec![say(&format!("{prompt}-answered"))]);
    trial.submit(chat, prompt, ENTER)?;
    chat.see(60.0, &format!("{prompt}-answered"))?;
    let (asked, back) = (trial.after(prompt, 0)?, trial.after(prompt, 1)?);
    let sent = *asked.sent.last().ok_or("the call was not sent")?;
    let result: Value = serde_json::from_str(back.tail.trim()).map_err(|error| format!("{tool} gave {error}: {:.300}", back.tail))?;
    if !result["running"].is_boolean() { return Err(format!("{tool} gave no job: {result:.300}")); }
    Ok((result, back.at.saturating_duration_since(sent).as_millis() as i64))
}

fn text<'a>(result: &'a Value, field: &str) -> &'a str { result[field].as_str().unwrap_or("") }

/// The process ids that a command wrote into a file of the project.
fn pids(trial: &Trial, name: &str, count: usize) -> Result<Vec<i32>, String> {
    let file = trial.product.project.join(name);
    let read = || -> Vec<i32> { std::fs::read_to_string(&file).unwrap_or_default().split_whitespace().filter_map(|word| word.parse().ok()).collect() };
    let mut found = vec![];
    if until(20.0, || {
        found = read();
        found.len() == count && found.iter().all(|pid| alive(*pid))
    }) { Ok(found) } else { Err(format!("expected {count} live process IDs in {name}")) }
}

fn row6() -> Seen {
    let trial = trial("direct6");
    let mut chat = trial.product.new_chat()?;
    let job = call(&trial, &mut chat, "job6", "bash", json!({"command": "echo $$ > job6; exec sleep 303", "background": true}))?.0;
    let job_pid = pids(&trial, "job6", 1)?[0];
    trial.provider.on("wait6", vec![Part::Tool("bash".into(), json!({"command": "echo $$ > wait6; sleep 304 & echo $! >> wait6; wait"}))]);
    trial.submit(&mut chat, "wait6", ENTER)?;
    let waited = pids(&trial, "wait6", 2)?;
    let pressed = Instant::now();
    trial.product.stop_turn(&mut chat);
    let ended = crate::checks::within(pressed, 6, || !waited.iter().any(|pid| alive(*pid)));
    let took = pressed.elapsed().as_millis();
    let job_lives = alive(job_pid);
    let next = call(&trial, &mut chat, "next6", "bash", json!({"command": "echo OK6"}))?.0;
    let good = ended && job_lives && text(&next, "output") == "OK6\n";
    Ok((good, format!("The command and its child were gone {took} ms after the key: {ended}. The background job lived on: {job_lives}. The next command printed {}", next["output"]),
        json!({"ended_ms": took as u64, "job": job, "next": next})))
}

fn row16() -> Seen {
    let trial = trial("direct16");
    let mut chat = trial.product.new_chat()?;
    let command = "echo HEAD16; head -c 1000000 /dev/zero | tr '\\0' y | fold -w 99; echo; echo TAIL16";
    let result = call(&trial, &mut chat, "ask16", "bash", json!({"command": command}))?.0;
    let output = text(&result, "output");
    let shown = output.chars().count();
    let good = shown <= 65_536 + 200 && output.starts_with("HEAD16") && output.trim_end().ends_with("TAIL16") && result["exit_code"] == 0;
    Ok((good, format!("1 MB came back as {shown} characters"), json!({"characters": shown, "bytes": output.len(), "exit_code": result["exit_code"]})))
}

fn row19() -> Seen {
    let trial = trial("direct19");
    let mut chat = trial.product.new_chat()?;
    let first = call(&trial, &mut chat, "ask19a", "bash", json!({"command": "printf a; printf b >&2; exit 3"}))?.0;
    call(&trial, &mut chat, "ask19b", "bash", json!({"command": "export ZZ19=1"}))?;
    let next = call(&trial, &mut chat, "ask19c", "bash", json!({"command": "echo [$ZZ19]"}))?.0;
    let good = first["exit_code"] == 3 && first["running"] == false && ["ab", "ba"].contains(&text(&first, "output")) && first["duration"].is_number()
        && next["exit_code"] == 0 && text(&next, "output") == "[]\n";
    Ok((good, format!("The call gave {first}, the next shell printed {}", next["output"]), json!({"first": first, "next": next})))
}

fn row20() -> Seen {
    let trial = trial("direct20");
    let mut chat = trial.product.new_chat()?;
    let (start, took) = call(&trial, &mut chat, "ask20", "bash", json!({"command": "echo BEGIN20; sleep 5; echo DONE20; exit 4", "background": true}))?;
    let handle = json!({"handle": start["handle"]});
    let during = call(&trial, &mut chat, "poll20a", "bash_poll", handle.clone())?.0;
    pause(5.5);
    let end = call(&trial, &mut chat, "poll20b", "bash_poll", handle)?.0;
    let good = took < 1500 && start["running"] == true && !text(&start, "handle").is_empty() && during["running"] == true
        && end["running"] == false && end["exit_code"] == 4 && text(&end, "output").contains("DONE20");
    Ok((good, format!("The call returned after {took} ms with running {}, the first poll said running {}, the second gave exit code {} and {}",
        start["running"], during["running"], end["exit_code"], end["output"]), json!({"start": start, "during": during, "end": end, "returned_ms": took})))
}

fn row21() -> Seen {
    let trial = trial("direct21");
    let mut chat = trial.product.new_chat()?;
    let start = call(&trial, &mut chat, "ask21a", "bash", json!({"command": "echo $$ > pids21; sleep 300 & echo $! >> pids21; sleep 301", "background": true}))?.0;
    let pids = pids(&trial, "pids21", 2)?;
    let before: Vec<bool> = pids.iter().map(|pid| alive(*pid)).collect();
    let at = Instant::now();
    let killed = call(&trial, &mut chat, "ask21b", "bash_kill", json!({"handle": start["handle"]}))?.0;
    let dead = crate::checks::within(at, 6, || !pids.iter().any(|pid| alive(*pid)));
    let good = before == [true, true] && dead && killed["running"] == false;
    Ok((good, format!("The shell and its child were alive, and both were gone {} ms after the prompt that killed them: {dead}", at.elapsed().as_millis()),
        json!({"start": start, "killed": killed, "alive_before": before, "dead": dead})))
}

fn row43() -> Seen {
    let trial = trial("direct43");
    let mut chat = trial.product.new_chat()?;
    trial.provider.on("ask43", vec![Part::Tool("bash".into(), json!({"command": "echo $$ > ran43; sleep 3; echo LATE43"}))]);
    trial.provider.on("LATE43", vec![say("finished43")]);
    trial.submit(&mut chat, "ask43", ENTER)?;
    pids(&trial, "ran43", 1)?;
    chat.send(QUIT);
    let left = chat.exit(10.0).ok_or("the UI did not quit")?;
    let detached = Instant::now();
    let clients = with_role(Role::Ui).len();
    let next = trial.provider.wait_for("LATE43", 20.0).is_some_and(|request| request.at >= detached && request.rule.as_deref() == Some("LATE43"));
    Ok((left.success() && clients == 0 && next, format!("The UI quit with {left}; {clients} clients were left. The next request with the output arrived: {next}"), json!({"clients": clients})))
}

fn row51() -> Seen {
    let trial = trial("direct51");
    let mut chat = trial.product.new_chat()?;
    call(&trial, &mut chat, "ask51", "bash", json!({"command": "echo $$ > pids51; sleep 305 & echo $! >> pids51; wait", "background": true}))?;
    let jobs = pids(&trial, "pids51", 2)?;
    let start = Instant::now();
    trial.product.shutdown()?;
    let ours = || processes().into_iter().filter(|process| matches!(process.role, Role::Door | Role::Session | Role::Python)).count();
    let gone = crate::checks::within(start, 15, || ours() == 0 && !jobs.iter().any(|pid| alive(*pid)));
    Ok((gone, format!("Service, session and job were gone after {} ms: {gone}", start.elapsed().as_millis()),
        json!({"jobs_alive": jobs.iter().map(|pid| alive(*pid)).collect::<Vec<_>>(), "ours": ours()})))
}

fn row66() -> Seen {
    let trial = trial("direct66");
    let trace = trial.product.root.join("trace");
    let mut chat = trial.product.traced_chat(&trace)?;
    chat.see(60.0, READY)?;
    let result = call(&trial, &mut chat, "ask66", "bash", json!({"command": "echo RAN66"}))?.0;
    chat.send(QUIT);
    chat.exit(20.0);
    trial.product.shutdown()?;
    let trace = std::fs::read_to_string(&trace).map_err(|error| error.to_string())?;
    let calls: Vec<&str> = trace.lines().filter(|line| line.contains("sa_family=")).collect();
    let outside: Vec<&&str> = calls.iter().filter(|line| crate::checks::leaves_the_machine(line)).collect();
    let loopback = calls.iter().filter(|line| line.contains("inet_addr(\"127.")).count();
    Ok((text(&result, "output") == "RAN66\n" && outside.is_empty() && loopback > 0,
        format!("A full turn with a command made {} connections: {loopback} to loopback and {} to another machine", calls.len(), outside.len()),
        json!({"connections": calls.len(), "loopback": loopback, "outside": outside.iter().take(10).collect::<Vec<_>>()})))
}
