//! One function per row of the parity matrix. A check judges from the screen, the provider's log, files and processes.
use crate::prime::{alive, kill, processes, until, with_role, Product, Role, ENTER, FOLLOW_UP, PRODUCT, QUIT};
use crate::provider::{cell, say, text_of, Part, Provider, Request};
use crate::term::Term;
use serde_json::{json, Value};
use std::process::Command;
use std::time::{Duration, Instant};

/// What a check saw: whether it matches the row, in words, and the raw facts.
type Seen = Result<(bool, String, Value), String>;

#[path = "wave.rs"]
mod wave;
use wave::*;
#[path = "suite.rs"]
mod suite;
use suite::*;

type Row = (u32, &'static str, &'static str, fn() -> Seen);
const ROWS: &[Row] = &[
    (1, "Version and help", "Version and help aliases agree, command help is specific, and the empty state stays empty", row1),
    (2, "Open a chat", "A cold prompt opens within a second, even with its surviving manager stopped, without saving a chat", row2),
    (3, "Type before ready", "One immediate Unicode submission reaches the model unchanged, exactly once", row3),
    (4, "Streaming answer", "Chunk k is on screen before chunk k+3 is sent, and the final text is equal", row4),
    (5, "Steer and follow up while busy", "Steering reaches the provider before the follow-up, each once", row5),
    (6, "Stop a turn", "The active stream closes within 1 s, the partial answer enters the next turn, and its tool call succeeds", row6),
    (7, "Choose model, thinking level and tier", "The chosen model, thinking effort and service tier reach the next request and survive resume", row7),
    (8, "Slash commands", "Built-in names and aliases complete or dispatch locally, a typo is corrected, and distant slash text reaches the provider", row8),
    (9, "Complete file names after @", "Completion respects ignored paths and inserts the selected project file at the start and in the middle", row9),
    (10, "Run a shell line with !", "Shell output survives resume, only ! enters model context, and Escape stops a running job", row10),
    (11, "Side question", "A side exchange during a held turn retains its own context and stays out of the main history", row11),
    (12, "Images", "A PNG reaches a vision model byte-for-byte, a text model refuses it, and imageModel redirects it", row12),
    (13, "Settings and key bindings", "Project precedence, a single settings edit and a live quit-key rebind", row13),
    (14, "Keys and sign-in", "A synthetic environment key reaches only the request header and leaves no output or journal trace", row14),
    (15, "Python state persists", "A later turn reads a variable that an earlier turn set", row15),
    (16, "Errors and long output", "A traceback, then the session goes on; 1 MB of output comes back bounded, with its head and its tail", row16),
    (17, "Long cell moves to the background", "The call returns within 3 s, a second cell runs meanwhile, and the model hears of the end", row17),
    (18, "Stop a background cell", "The cell ends within 5 s and earlier variables exist; the model hears when state is lost", row18),
    (19, "Run a shell command", "Exit code 3, both streams in the output, and no shell state in the next call", row19),
    (20, "Background shell job", "The turn ends; a notice that names the job starts a new request without the user", row20),
    (21, "Kill a job and its children", "The shell and its child are both dead within 6 s", row21),
    (22, "Persistent shell", "The same process runs on after a shutdown, and its output has no gap", row22),
    (23, "Exact edit", "Only the edit with one match, in a file that was read, changes a file", row23),
    (24, "Patch over several files", "A bad second hunk changes neither file, unsafe patches fail, and a good patch preserves mode and line endings", row24),
    (25, "Python state after a reopen", "The variable is back and the model is told that the open socket is missing", row25),
    (26, "Python process dies", "The tool result is an error and the next cell runs", row26),
    (27, "Start a child", "spawn returns before the child answers; the child is a session of its own with its own process", row27),
    (28, "Start many", "A repeated name creates no child; a valid list of 10 creates 10, returned in order", row28),
    (29, "Collect results", "No wait returns at once, wait-any returns with the first, a short wait ends without an error", row29),
    (30, "Depth limit", "Depth 2 and 3 stop at the configured bound, including after a full restart", row30),
    (31, "Message to the parent", "A child's message wakes the idle parent", row31),
    (32, "List, rename, delete children", "Rename a held child, reject a duplicate name, then delete it and its process", row32),
    (33, "Save and resume", "The old text is on screen by id and by path, and the next request has the full history", row33),
    (34, "Browse and switch sessions", "Browse 100 saved chats beside a held turn and switch to the unique search result", row34),
    (35, "Scroll a long chat", "Page back over 5,000 consecutive messages with under 10 MiB client RSS spread", row35),
    (36, "Read Prime Agent session files", "A version 3 journal with an unknown record opens intact and remains an exact prefix after a turn", row36),
    (37, "Repair a cut-off file", "Truncated and zero-filled tails are removed without losing complete turns", row37),
    (38, "Rows survive a crash", "A completed answer is synced to its journal and survives abrupt termination and resume", row38),
    (39, "One writer per session", "A second opener joins the original worker, with a single request and a single journal entry per turn", row39),
    (40, "Fork, clone, tree and labels", "Fork at a middle prompt with a linked branch, isolated history and byte-identical original", row40),
    (41, "Rename, archive, delete, search", "Rename live, observe the change in another picker and JSON, search and open the right session", row41),
    (42, "Export and import", "Round-trip JSONL between installations, keep history and encode markup as inert HTML data", row42),
    (43, "Close the UI while work runs", "The tool runs and the next request arrives with no client open", row43),
    (44, "Reattach during a turn", "A client that attaches in mid-stream shows the text it missed, then the rest, each part once", row44),
    (45, "Two clients on one session", "Both show the prompt and the same answer", row45),
    (46, "The door dies", "A new manager appears unaided within 5 s, the worker saves the answer once, and the next client attaches immediately", row46),
    (47, "The session dies", "Only queued prompts resume automatically, interruption is visible, and manual reopen works after at most five retries", row47),
    (48, "Session without a file", "An ephemeral chat runs a turn, saves no journal and releases the worker within 40 seconds", row48),
    (49, "Idle sessions are released", "Idle eviction releases the worker and Python within two minutes, resume restores state", row49),
    (50, "Update without losing work", "Reject a corrupt local update archive during a held turn without replacing the worker or losing work", row50),
    (51, "Stop and shut down", "A stop ends one session only; 15 s after a shutdown with a job and a child running, no process of the product is alive", row51),
    (52, "Nine provider APIs", "All nine API formats deliver thinking, text, a cell call, usage and a correctly routed follow-up", row52),
    (53, "Certificates", "TLS requires the correct authority and hostname including TLS 1.2 without ALPN", row53),
    (54, "Retry", "429 honors both Retry-After delays, 400 is asked once, a cut stream gives the final text once", row54),
    (55, "Failover", "Bounded failover, visible backup, primary reset and no retry after stop", row55),
    (56, "Compaction", "Manual compaction persists a requested summary, shrinks the next request and retains the journal", row56),
    (57, "Print mode", "Only the answer on stdout, exit code 0, all three inputs in the request, and a non-zero code on a provider error", row57),
    (58, "JSON, RPC, ACP and A2A modes", "JSON and RPC complete turns, RPC survives malformed input, ACP initializes and A2A advertises streaming", row58),
    (59, "Goals, autonomous mode, refine", "A goal continues to a budget-limited wrap-up and a failing gate stops after one retry", row59),
    (60, "Schedules and heartbeats", "With the client closed, run a scheduled prompt once and never run a cancelled one", row60),
    (61, "MCP servers", "Register, list, call and remove a local stdio MCP tool and reap its server", row61),
    (62, "Web search", "Search a local TLS fixture with a header-only key, return a hit and expose a 500 failure", row62),
    (63, "Skills, prompts, project files, packages", "Load project instructions and a named skill, report a broken skill, expand the selected body", row63),
    (64, "Print the system prompt", "Preview matches the actual system prompt and the opt-out excludes both project layers", row64),
    (65, "Factory runs (off by default)", "Factory execution is disabled until explicitly enabled, then validates the machine reference", row65),
    (66, "Offline and no tracking", "A full turn makes no connection that leaves the machine", row66),
    (67, "Health commands", "Distinguish a dead manager, clean the stale socket and preserve a running turn", row67),
];

fn select(rows: &[u32]) -> Result<Vec<&'static Row>, Vec<u32>> {
    let missing: Vec<_> = rows.iter().copied().filter(|id| !ROWS.iter().any(|r| r.0 == *id)).collect();
    if !missing.is_empty() { return Err(missing); }
    Ok(ROWS.iter().filter(|r| rows.is_empty() || rows.contains(&r.0)).collect())
}

pub fn run(rows: &[u32]) {
    let selected = select(rows).unwrap_or_else(|missing| {
        eprintln!("unregistered row IDs: {missing:?}");
        std::process::exit(2);
    });
    for (row, name, expected, check) in selected {
        let start = Instant::now();
        let result = check();
        let failure = crate::common::take_failure();
        let (verdict, observed, evidence) = match failure.map_or(result, Err) {
            Ok((true, observed, evidence)) => ("PASS", observed, evidence),
            Ok((false, observed, evidence)) => ("DIFFERS", observed, evidence),
            Err(error) => ("DIFFERS", error, Value::Null),
        };
        println!("{}", json!({"row": row, "name": name, "product": PRODUCT, "verdict": verdict, "observed": observed, "expected": expected,
            "evidence": evidence, "seconds": start.elapsed().as_secs_f64()}));
    }
}

/// One product installation with its own scripted provider.
pub struct Trial {
    pub provider: Provider,
    pub product: Product,
}

impl Trial {
    pub fn new(name: &str, settings: Value) -> Self {
        let provider = Provider::start();
        let product = Product::new(name, &provider.url, settings);
        Self { provider, product }
    }

    /// Type `text`, wait until the input box shows it, then press `key`.
    pub fn submit(&self, term: &mut Term, text: &str, key: &[u8]) -> Result<Instant, String> {
        term.send(self.product.prompt(text).as_bytes());
        term.see(10.0, text)?;
        let at = Instant::now();
        term.send(key);
        Ok(at)
    }

    /// Send a prompt that the model answers with one cell. Returns what the model then got back.
    pub fn cell(&self, term: &mut Term, prompt: &str, code: &str) -> Result<String, String> {
        self.cell_with(term, prompt, code, json!({})).map(|request| request.tail)
    }

    fn cell_with(&self, term: &mut Term, prompt: &str, code: &str, more: Value) -> Result<Request, String> {
        self.provider.on(prompt, vec![Part::Cell(code.into(), more)]);
        self.provider.on("", vec![say(&format!("{prompt}-answered"))]);
        self.submit(term, prompt, ENTER)?;
        term.see(60.0, &format!("{prompt}-answered"))?;
        self.after(prompt, 1)
    }

    /// The request that `rule` answered, or the nth one after it in the same conversation.
    pub fn after(&self, rule: &str, n: usize) -> Result<Request, String> {
        let log = self.provider.log();
        let at = log.iter().position(|request| request.rule.as_deref() == Some(rule)).ok_or(format!("{rule} never reached the provider"))?;
        let same = |request: &&Request| messages(request).iter().any(|message| !matches!(message["role"].as_str(), Some("system" | "assistant")) && text_of(message).contains(rule));
        log.iter().skip(at).filter(same).nth(n).cloned().ok_or(format!("no request {n} places after {rule}"))
    }

    /// The id of the one live session that the product lists.
    pub fn session(&self) -> Result<String, String> {
        let list = self.product.list();
        let id = list.first().and_then(|session| session["activeSessionId"].as_str());
        id.map(Into::into).ok_or(format!("no live session in {}", Value::from(list.clone())))
    }

    fn only(&self, role: Role) -> Result<i32, String> {
        match with_role(role.clone()).as_slice() {
            [one] => Ok(one.pid),
            many => Err(format!("expected one {role:?} process, found {many:?}")),
        }
    }
}

fn short(text: &str) -> String {
    let count = text.chars().count();
    if count <= 900 {
        return text.into();
    }
    let (head, tail): (String, String) = (text.chars().take(450).collect(), text.chars().skip(count - 450).collect());
    format!("{head} [... {count} characters ...] {tail}")
}

fn messages(request: &Request) -> &[Value] {
    request.body["messages"].as_array().map_or(&[], Vec::as_slice)
}

/// A screen without its empty lines.
fn compact(screen: &str) -> String {
    screen.lines().map(str::trim_end).filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
}

/// Signed milliseconds between two moments.
fn ms(from: Instant, to: Instant) -> i64 {
    if to >= from { (to - from).as_millis() as i64 } else { -((from - to).as_millis() as i64) }
}

pub fn pause(seconds: f64) {
    std::thread::sleep(Duration::from_secs_f64(seconds));
}

/// The numbers that follow `word` in a cell's output.
fn numbers(text: &str, word: &str) -> Vec<i32> {
    let rest = text.split_once(word).map_or("", |(_, rest)| rest);
    let line = rest.lines().next().unwrap_or("");
    line.split(|letter: char| !letter.is_ascii_digit()).filter_map(|number| number.parse().ok()).collect()
}

fn row15() -> Seen {
    let trial = Trial::new("row15", json!({}));
    let mut chat = trial.product.new_chat()?;
    let first = trial.cell(&mut chat, "ask15a", "x = 41\nprint('SET')")?;
    let second = trial.cell(&mut chat, "ask15b", "print(x + 1)")?;
    Ok((second.trim() == "42", format!("The second turn's cell gave {second:?}"), json!({"first": first, "second": second})))
}

fn row16() -> Seen {
    let trial = Trial::new("row16", json!({}));
    let mut chat = trial.product.new_chat()?;
    let error = trial.cell(&mut chat, "ask16a", "raise ValueError('boom16')")?;
    let next = trial.cell(&mut chat, "ask16b", "print('ALIVE16')")?;
    let code = "print('HEAD16')\nprint('\\n'.join('y' * 99 for _ in range(10000)))\nprint('TAIL16')";
    let long = trial.cell(&mut chat, "ask16c", code)?;
    let good = error.contains("Traceback") && error.contains("boom16") && next.contains("ALIVE16");
    let bounded = long.len() < 200_000 && long.contains("HEAD16") && long.contains("TAIL16");
    Ok((good && bounded, format!("The error came back with its traceback, the next cell ran, and 1,000,014 bytes came back as {} bytes", long.len()),
        json!({"error": short(&error), "next": next, "long": short(&long)})))
}

fn row17() -> Seen {
    let trial = Trial::new("row17", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.cell(&mut chat, "ask17a", "print('WARM')")?;
    let code = "import asyncio\nawait asyncio.sleep(5)\nprint('LATE17')";
    trial.provider.on("ask17b", vec![Part::Cell(code.into(), json!({"timeout": 1}))]);
    trial.provider.on("", vec![cell("print('BESIDE17')")]);
    trial.provider.on("BESIDE17", vec![say("idle17")]);
    trial.provider.on("", vec![say("heard17")]);
    trial.submit(&mut chat, "ask17b", ENTER)?;
    chat.see(20.0, "idle17")?;
    let woke = trial.provider.wait(60.0, |log| log.last().is_some_and(|request| request.rule.as_deref() == Some("") && !request.tail.contains("keeps running")));
    let (asked, returned, beside) = (trial.after("ask17b", 0)?, trial.after("ask17b", 1)?, trial.after("ask17b", 2)?);
    let cell_sent = *asked.sent.first().ok_or("no recorded cell send")?;
    let late = trial.after("ask17b", 3);
    let notice = late.as_ref().map(|request| request.tail.clone()).unwrap_or_default();
    let facts = json!({"returned_ms": ms(cell_sent, returned.at), "result": returned.tail, "beside_ms": ms(cell_sent, beside.at), "beside": beside.tail,
        "notice_ms": late.as_ref().map(|request| ms(cell_sent, request.at)).ok(), "notice": notice});
    let good = ms(cell_sent, returned.at) < 3000 && beside.tail.contains("BESIDE17") && ms(cell_sent, beside.at) < 5000 && woke && !notice.is_empty();
    let has_output = notice.contains("LATE17");
    Ok((good, format!("The call returned after {} ms and a second cell ran at {} ms. A new request came by itself at {} ms; it {} the cell's output",
        facts["returned_ms"], facts["beside_ms"], facts["notice_ms"], if has_output { "holds" } else { "does not hold" }), facts))
}

fn row19() -> Seen {
    let trial = Trial::new("row19", json!({}));
    let mut chat = trial.product.new_chat()?;
    let code = "r = await bash('printf a; printf b >&2; exit 3')\nprint('RESULT', r.exit_code, repr(r.output), r.duration)\nawait bash('export ZZ19=1')\nr = await bash('echo [$ZZ19]')\nprint('NEXT', r.output)";
    let result = trial.cell(&mut chat, "ask19", code)?;
    let good = (result.contains("RESULT 3 'ab'") || result.contains("RESULT 3 'ba'")) && result.contains("NEXT []");
    Ok((good, format!("The cell printed {result:?}"), json!({"result": result})))
}

fn row20() -> Seen {
    let trial = Trial::new("row20", json!({}));
    let mut chat = trial.product.new_chat()?;
    // The job writes the moment it ends, so the delay of the notice is known.
    let mut wake = |word: &str, last: &str| -> Result<(i64, String), String> {
        let stamp = trial.product.project.join(word);
        let job = format!("sleep 2; date +%s%N > {word}; {last}");
        trial.provider.on(&format!("ask-{word}"), vec![cell(&format!("h = bash('{job}')\nprint('STARTED')"))]);
        trial.provider.on("STARTED", vec![say(&format!("over-{word}"))]);
        trial.provider.on(&job, vec![say(&format!("heard-{word}"))]);
        trial.submit(&mut chat, &format!("ask-{word}"), ENTER)?;
        chat.see(30.0, &format!("over-{word}"))?;
        chat.see(90.0, &format!("heard-{word}")).map_err(|error| format!("{error}\n{:?}", trial.provider.log().last().map(|request| request.tail.clone())))?;
        let notice = trial.after(&job, 0)?;
        let done: u128 = std::fs::read_to_string(stamp).unwrap_or_default().trim().parse().map_err(|_| "the job left no time")?;
        let arrived = std::time::SystemTime::now().checked_sub(notice.at.elapsed()).ok_or("invalid notice time")?;
        let arrived = arrived.duration_since(std::time::UNIX_EPOCH).map_err(|error| error.to_string())?.as_nanos();
        let elapsed = i64::try_from(arrived).map_err(|_| "invalid notice")? - i64::try_from(done).map_err(|_| "invalid timestamp")?;
        Ok((elapsed / 1_000_000, notice.tail))
    };
    let (good_ms, good) = wake("good20", "echo DONE")?;
    let (bad_ms, bad) = wake("bad20", "exit 7")?;
    Ok((true, format!("With no user action a request that names the command came {good_ms} ms after a job that succeeded, and {bad_ms} ms after a job that failed"),
        json!({"success_ms": good_ms, "success_notice": good, "failure_ms": bad_ms, "failure_notice": bad})))
}

pub fn within(start: Instant, seconds: u64, done: impl FnMut() -> bool) -> bool {
    let limit = Duration::from_secs(seconds);
    until(limit.saturating_sub(start.elapsed()).as_secs_f64(), done) && start.elapsed() <= limit
}

fn row21() -> Seen {
    let trial = Trial::new("row21", json!({}));
    let mut chat = trial.product.new_chat()?;
    let code = "import asyncio\nh = bash('sleep 300 & echo CHILD $!; sleep 301')\nwhile 'CHILD' not in h.output(): await asyncio.sleep(0.05)\nprint('PIDS', h.pid, h.output())";
    let result = trial.cell(&mut chat, "ask21a", code)?;
    let pids = numbers(&result, "PIDS");
    let before: Vec<_> = pids.iter().map(|pid| alive(*pid)).collect();
    let start = Instant::now();
    trial.cell(&mut chat, "ask21b", "h.kill()\nprint('KILLED')")?;
    let dead = within(start, 6, || !pids.iter().any(|pid| alive(*pid)));
    let good = pids.len() == 2 && before == [true, true] && dead;
    Ok((good, format!("The shell and its child were alive, and both were gone {} ms after the prompt that killed them", start.elapsed().as_millis()),
        json!({"result": result, "pids": pids.len(), "alive_before": before, "dead": dead})))
}

fn row23() -> Seen {
    let trial = Trial::new("row23", json!({}));
    let files = [("one.txt", "alpha beta\n"), ("two.txt", "dup dup\n"), ("unread.txt", "never read\n")];
    for (name, text) in files {
        std::fs::write(trial.product.project.join(name), text).map_err(|error| error.to_string())?;
    }
    let mut chat = trial.product.new_chat()?;
    let code = "open('one.txt').read(); open('two.txt').read()\nasync def attempt(path, old):\n    try: print(path, old, 'OK', await edit(path=path, old_str=old, new_str='gamma'))\n    except Exception as e: print(path, old, 'REFUSED', type(e).__name__, e)\nawait attempt('one.txt', 'beta')\nawait attempt('one.txt', 'missing')\nawait attempt('two.txt', 'dup')\nawait attempt('unread.txt', 'never')";
    let result = trial.cell(&mut chat, "ask23", code)?;
    let now: Vec<String> = files.iter().map(|(name, _)| std::fs::read_to_string(trial.product.project.join(name)).unwrap_or_default()).collect();
    let good = now == ["alpha gamma\n", "dup dup\n", "never read\n"] && result.matches("REFUSED").count() == 3;
    Ok((good, format!("One edit worked and {} were refused; the files now hold {now:?}", result.matches("REFUSED").count()), json!({"result": result, "files": now})))
}

fn row27() -> Seen {
    let trial = Trial::new("row27", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.provider.on("ask27", vec![cell("h = await rlm.spawn('TASK27 say hello', name='kid27')\nprint('SPAWNED27', h.name)")]);
    trial.provider.on("SPAWNED27", vec![Part::Sleep(1500), say("parent-over27")]);
    trial.provider.on("TASK27", vec![Part::Hold("kid27"), say("kid-answer27")]);
    trial.provider.on("kid27", vec![say("noted27")]);
    trial.submit(&mut chat, "ask27", ENTER)?;
    chat.see(30.0, "parent-over27")?;
    let child = trial.provider.wait_for("TASK27", 20.0).ok_or("the child's task never reached the provider")?;
    let spawned = trial.provider.with("SPAWNED27").into_iter().next().ok_or("spawn never returned")?;
    let (sessions, workers) = (trial.product.list().len(), with_role(Role::Session).len());
    let files = trial.product.session_files().len();
    trial.provider.release("kid27");
    chat.see(60.0, "noted27")?;
    let told = trial.provider.with("kid27").into_iter().next_back().ok_or("missing child notice")?.tail;
    let parent_end = spawned.ended.map(|(at, _)| at).ok_or("the parent's turn never ended")?;
    let good = spawned.at < child.at && workers == 2;
    Ok((good, format!("spawn returned {} ms before the child's first request, which came {} ms after the parent's turn ended. {workers} session processes, {sessions} listed sessions. The parent was told by itself",
        ms(spawned.at, child.at), ms(parent_end, child.at)),
        json!({"spawn_before_child_ms": ms(spawned.at, child.at), "child_after_parent_turn_ms": ms(parent_end, child.at), "session_processes": workers,
            "listed": sessions, "root_session_files": files, "child_prompt": short(&child.tail), "parent_told": short(&told)})))
}

fn row28() -> Seen {
    let trial = Trial::new("row28", json!({}));
    let mut chat = trial.product.new_chat()?;
    let bad = "try:\n    await rlm.spawn_many([{'prompt': 'BAD28', 'name': 'a'}, {'prompt': 'BAD28', 'name': 'b'}, {'prompt': 'BAD28', 'name': 'a'}])\nexcept Exception as e: print('REFUSED28', type(e).__name__, e)\nprint('CHILDREN', len(await rlm.list_subagents()))";
    let refused = trial.cell(&mut chat, "ask28a", bad)?;
    let start = Instant::now();
    let many = "import time\nt = time.time()\nhs = await rlm.spawn_many([{'prompt': f'TASK28-{i}', 'name': f'n{i}'} for i in range(10)])\nprint('NAMES', [h.name for h in hs], 'SECONDS', round(time.time() - t, 2))";
    for _ in 0..10 {
        trial.provider.on("TASK28-", vec![say("kid28")]);
    }
    let made = trial.cell(&mut chat, "ask28b", many)?;
    let reached = trial.provider.wait(60.0, |log| log.iter().filter(|request| request.tail.contains("TASK28-")).count() >= 10);
    let tasks: std::collections::BTreeSet<_> = trial.provider.with("TASK28-").iter().filter_map(|request| numbers(&request.tail, "TASK28-").first().copied()).collect();
    let names = "['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9']";
    let good = refused.contains("REFUSED28") && refused.contains("CHILDREN 0") && trial.provider.with("BAD28").is_empty() && made.contains(names) && reached && tasks.len() == 10;
    Ok((good, format!("The list with a repeated name was refused with no child. The list of 10 returned in order, and {} tasks reached the provider {} ms after the prompt", tasks.len(), start.elapsed().as_millis()),
        json!({"refused": refused, "made": made, "tasks": tasks.len(), "session_processes": with_role(Role::Session).len(), "python_processes": with_role(Role::Python).len()})))
}

fn row29() -> Seen {
    let trial = Trial::new("row29", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.provider.on("FAST29", vec![Part::Sleep(1000), say("fast-done")]);
    trial.provider.on("SLOW29", vec![Part::Hold("slow29"), say("slow-done")]);
    let code = "import time\nasync def show(word, **how):\n    t = time.time()\n    rows = await rlm.collect([a, b], **how)\n    print(word, round(time.time() - t, 2), [(r.session_name, r.status, r.settled, r.answer_text) for r in rows])\na = await rlm.spawn('FAST29', name='fast')\nb = await rlm.spawn('SLOW29', name='slow')\nawait show('NOW')\nawait show('ANY', timeout_ms=20000, wait_any=True)\nawait show('SHORT', timeout_ms=1500)";
    let result = trial.cell(&mut chat, "ask29", code)?;
    trial.provider.release("slow29");
    let seconds = |word: &str| result.split_once(word).and_then(|(_, rest)| rest.split_whitespace().next()?.parse::<f64>().ok()).unwrap_or(-1.0);
    let (now, any, limited) = (seconds("NOW"), seconds("ANY"), seconds("SHORT"));
    let line = |word: &str| result.lines().find(|line| line.starts_with(word)).unwrap_or("").to_string();
    let good = (0.0..0.5).contains(&now) && (0.0..15.0).contains(&any) && line("ANY").contains("True") && line("ANY").contains("False") && (1.4..3.0).contains(&limited);
    Ok((good, format!("No wait took {now} s, wait-any {any} s with one child settled, and the 1.5 s wait {limited} s without an error"), json!({"result": result})))
}

// Only newly returned tool messages count. Older tool results can occur
// in every subsequent request, including the first request after resume.
fn depth_result(log: &[Request], marker: &str) -> Result<(usize, String), String> {
    let requests: Vec<_> = log.iter().enumerate().filter(|(_, r)| r.tail.contains(marker)).collect();
    let [(index, sent)] = requests.as_slice() else {
        return Err(format!("{marker}: expected one request, got {}", requests.len()));
    };
    if sent.rule.as_deref() != Some(marker) || sent.route != CHAT_ROUTE || sent.sent.is_empty() || sent.failure_status.is_some() {
        return Err(format!("{marker}: scripted call was not sent"));
    }
    let input = messages(sent);
    let start = input.iter().rposition(|m| m["role"] == "assistant").map_or(0, |i| i + 1);
    let task = format!("[task from parent]\n\n{marker}");
    let users = input[start..].iter().filter(|m| m["role"] == "user").map(text_of);
    if users.filter(|s| s == marker || *s == task).count() != 1 {
        return Err(format!("{marker}: missing fresh task prompt"));
    }
    let call = format!("call-{index}-0");
    let mut results = vec![];
    for request in &log[index + 1..] {
        let rows = messages(request);
        let Some(at) = rows.iter().rposition(|m| m["role"] == "assistant") else { continue };
        for message in &rows[at + 1..] {
            if message["role"] == "tool" && message["tool_call_id"] == call {
                if request.route != CHAT_ROUTE { return Err(format!("{marker}: wrong reply route")); }
                let calls = rows[at]["tool_calls"].as_array().map_or(&[][..], Vec::as_slice);
                if !matches!(calls, [one] if one["id"] == call && one["function"]["name"] == "python_repl") {
                    return Err(format!("{marker}: reply without its Python call"));
                }
                results.push(text_of(message).trim().to_owned());
            }
        }
    }
    if results.len() != 1 { return Err(format!("{marker}: expected one tool result, got {}", results.len())); }
    Ok((*index, results.remove(0)))
}

fn depth_chain(log: &[Request], phase: &str, limit: u32) -> Result<Vec<String>, String> {
    let mut trace = vec![];
    let mut first_possible = 0;
    for level in 0..=limit {
        let (index, result) = depth_result(log, &format!("{phase}-{level}"))?;
        if index < first_possible { return Err(format!("{phase}: child preceded its parent")); }
        first_possible = index + 1;
        let attempt = level + 1;
        let valid = if level < limit {
            result == format!("MADE30 {attempt}")
        } else {
            let prefix = format!("REFUSED30 {attempt} ");
            result == format!("{prefix}child depth exceeds rlmMaxDepth limit {limit}") ||
                result == format!("{prefix}RLM recursion depth limit reached (RLM_DEPTH={limit}, RLM_MAX_DEPTH={limit})")
        };
        if !valid { return Err(format!("{phase} attempt {attempt}: unexpected result {}", short(&result))); }
        trace.push(result);
    }
    if log.iter().any(|r| r.tail.contains(&format!("{phase}-{}", limit + 1))) {
        return Err(format!("{phase}: refused child reached the provider"));
    }
    Ok(trace)
}

fn depth_history(rows: &[Value]) -> bool {
    let mut expected = [("user", "first30-0"), ("assistant", "settled-first30"), ("user", "again30-0")].into_iter();
    for row in rows {
        let text = text_of(row);
        if matches!(text.as_str(), "first30-0" | "settled-first30" | "again30-0")
            && expected.next() != Some((row["role"].as_str().unwrap_or(""), text.as_str())) { return false; }
    }
    expected.next().is_none()
}

fn row30() -> Seen {
    fn chain(name: &str, settings: Value, limit: u32) -> Result<Value, String> {
        let trial = Trial::new(name, settings);
        let mut chat = trial.product.new_chat()?;
        let run = |chat: &mut Term, phase: &str| -> Result<(), String> {
            for level in 0..=limit {
                let attempt = level + 1;
                let code = format!("try:\n    h = await rlm.spawn('{phase}-{attempt}', name='child{attempt}-{phase}')\n    print('MADE30', {attempt})\nexcept Exception as e: print('REFUSED30', {attempt}, e)");
                trial.provider.on(&format!("{phase}-{level}"), vec![cell(&code)]);
            }
            let answer = format!("settled-{phase}");
            trial.provider.on("MADE30 1", vec![say(&answer)]);
            trial.submit(chat, &format!("{phase}-0"), ENTER)?;
            chat.see(30.0, &answer)?;
            until(60.0, || trial.provider.wait(0.1, |log| depth_result(log, &format!("{phase}-{limit}")).is_ok())
                || crate::prime::interrupted(&chat.text()));
            quit(chat)?;
            if !trial.product.shutdown()?.status.success() || !until(5.0, || with_role(Role::Session).is_empty()) {
                return Err(format!("{phase}: session workers did not shut down cleanly"));
            }
            depth_chain(&trial.provider.log(), phase, limit)?;
            Ok(())
        };
        run(&mut chat, "first30")?;
        let parent = || {
            let files: Vec<_> = trial.product.session_files().into_iter().filter(|p| {
                std::fs::read(p).ok().and_then(|bytes| journal(&bytes).ok()).is_some_and(|rows|
                    count(&rows, "user", "first30-0") == 1 && count(&rows, "assistant", "settled-first30") == 1)
            }).collect();
            if files.len() != 1 { return Err("expected one saved depth probe parent".to_string()); }
            files[0].canonicalize().map_err(|e| e.to_string())
        };
        let original = parent()?;
        let cursor = trial.provider.log().len();
        let mut resumed = trial.product.resume(original.to_str().ok_or("invalid path")?)?;
        resumed.see(30.0, "settled-first30")?;
        if trial.provider.log().len() != cursor { return Err("unexpected request on reopen".into()); }
        run(&mut resumed, "again30")?;
        let rows = journal(&std::fs::read(&original).map_err(|e| e.to_string())?)?;
        if parent()? != original || count(&rows, "user", "again30-0") != 1 || count(&rows, "assistant", "settled-again30") != 1 {
            return Err("depth check resumed a different parent".into());
        }
        let log = trial.provider.log();
        let resume = log.get(cursor).ok_or("missing resumed request")?;
        if resume.rule.as_deref() != Some("again30-0") || !depth_history(messages(resume)) {
            return Err("resumed request missing the original exchange".into());
        }
        Ok(json!({"limit":limit, "first":depth_chain(&log, "first30", limit)?,
            "resumed":depth_chain(&log, "again30", limit)?}))
    }
    let normal = chain("row30a", json!({}), 2)?;
    let raised = chain("row30b", json!({"rlmMaxDepth": 3}), 3)?;
    Ok((true, "Both chains stopped at the configured bound before and after resume".into(),
        json!({"default": normal, "limit_3": raised})))
}

fn row43() -> Seen {
    let trial = Trial::new("row43", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.provider.on("ask43", vec![say("begun43 "), Part::Hold("hold43"), cell("open('ran43.txt', 'w').write('x')\nprint('RAN43')")]);
    trial.provider.on("RAN43", vec![say("finished43")]);
    trial.submit(&mut chat, "ask43", ENTER)?;
    chat.see(20.0, "begun43")?;
    chat.send(QUIT);
    let left = chat.exit(10.0).ok_or("the UI did not quit")?;
    let detached = Instant::now();
    let clients = with_role(Role::Ui).len();
    trial.provider.release("hold43");
    let next = trial.provider.wait_for("RAN43", 20.0);
    let ran = trial.product.project.join("ran43.txt").exists();
    let good = left.success() && clients == 0 && next.as_ref().is_some_and(|r| r.at >= detached && r.rule.as_deref() == Some("RAN43")) && ran;
    Ok((good, format!("The UI quit with {left}; {clients} clients were left. The tool ran: {ran}. The next request arrived: {}", next.is_some()), json!({"clients": clients, "tool_ran": ran})))
}

/// Start a turn whose answer stops in the middle, and return the chat that shows the first half.
fn half_answer(trial: &Trial, word: &str, gate: &'static str) -> Result<Term, String> {
    let mut chat = trial.product.new_chat()?;
    trial.provider.on(&format!("ask{word}"), vec![say(&format!("first-{word} ")), say(&format!("half-{word} ")), Part::Hold(gate), say(&format!("second-{word} ")), say(&format!("end-{word}"))]);
    trial.submit(&mut chat, &format!("ask{word}"), ENTER)?;
    chat.see(20.0, &format!("half-{word}"))?;
    if trial.after(&format!("ask{word}"), 0)?.sent.len() < 2 { return Err("missing initial stream deltas".into()); }
    Ok(chat)
}

fn row44() -> Seen {
    let trial = Trial::new("row44", json!({}));
    let chat = half_answer(&trial, "44", "hold44")?;
    drop(chat);
    let second = trial.product.attach(&trial.session()?)?;
    second.see(20.0, "ask44")?;
    pause(3.0);
    let middle = second.text();
    trial.provider.release("hold44");
    let whole = second.see(20.0, "first-44 half-44 second-44 end-44");
    pause(1.0);
    let text = second.text();
    let missed = middle.contains("first-44 half-44");
    let once = whole.is_ok() && text.matches("first-44").count() == 1 && text.matches("end-44").count() == 1;
    Ok((missed && once, format!("3 s after the attach, with the stream on hold, the text already sent was on screen: {missed}. When the rest arrived, the whole text was there once: {once}"),
        json!({"screen_on_hold": compact(&middle), "screen_at_end": compact(&text)})))
}

fn row46() -> Seen {
    let trial = Trial::new("row46", json!({}));
    let chat = half_answer(&trial, "46", "hold46")?;
    let session = trial.session()?;
    let (door, worker) = (trial.only(Role::Door)?, trial.only(Role::Session)?);
    let killed = Instant::now();
    kill(door);
    // Does the attached client, or anything else, start a new door?
    // No list, attach or other command may trigger the replacement.
    let mut replacement = None;
    let door_returned = until(5.0, || {
        if let [new] = with_role(Role::Door).as_slice() {
            if new.pid != door && !alive(door) && killed.elapsed() <= Duration::from_secs(5) {
                replacement = Some(new.pid);
                return true;
            }
        }
        false
    });
    trial.provider.release("hold46");
    let whole = "first-46 half-46 second-46 end-46";
    let answered = |term: &Term| term.wait(30.0, |screen| {
        screen.matches(whole).count() == 1 && screen.matches("ask46").count() == 1
    }).is_ok();
    let original = answered(&chat);
    let first_try = trial.product.attach(&session)?;
    let at_once = first_try.wait(5.0, |s| s.matches(whole).count() == 1 && s.matches("ask46").count() == 1).is_ok();
    let refusal = first_try.text().lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("").trim().to_string();
    let known = until(10.0, || {
        let list = trial.product.list();
        matches!(list.as_slice(), [one] if one["activeSessionId"] == session)
    });
    let known_ms = killed.elapsed().as_millis() as u64;
    let id = trial.session().unwrap_or_default();
    let again = id == session && trial.product.attach(&id).is_ok_and(|term| answered(&term));
    let adopted = matches!(with_role(Role::Door).as_slice(), [one] if Some(one.pid) == replacement);
    let saved = trial.product.session_files().iter().any(|p| {
        std::fs::read_to_string(p).is_ok_and(|data| data.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|row| row["message"]["role"] == "assistant" && text_of(&row["message"]).trim() == whole)
            .count() == 1)
    });
    let same = with_role(Role::Session).iter().map(|process| process.pid).collect::<Vec<_>>() == [worker];
    let requests = trial.provider.log().len();
    let pass = original && door_returned && adopted && at_once && known && again && same && saved && requests == 1;
    Ok((pass, format!("Spontaneous door: {door_returned}, still serving: {adopted}, original UI: {original}, first attach: {at_once}, listed: {known}, same ID on reattach: {again}, same worker: {same}, saved: {saved}, requests: {requests}"),
        json!({"door_returned_by_itself": door_returned, "replacement_still_serving": adopted,
            "attached_at_once": at_once, "refusal": refusal, "listed": known, "listed_ms": known_ms,
            "id_before": session, "id_after": id, "original_screen": original, "same_session_process": same,
            "reattached": again, "saved": saved, "requests": requests, "screen": compact(&chat.text())})))
}

/// Kill the session process during a turn and list what the provider gets afterwards without any user action.
/// Every prompt, answer and cell of one trial contains `name`, so each request can be shown as the list of those texts.
fn crash(name: &'static str, second: Option<&[u8]>, after_a_cell: bool, client_stays: bool) -> Result<Value, String> {
    let trial = Trial::new(name, json!({}));
    let mut chat;
    if after_a_cell {
        chat = trial.product.new_chat()?;
        trial.provider.on(&format!("ask-{name}"), vec![cell(&format!("open('ran', 'a').write('x')\nprint('cell-{name}')"))]);
        trial.provider.on(&format!("cell-{name}"), vec![say(&format!("half-{name}")), Part::Hold(name)]);
        trial.submit(&mut chat, &format!("ask-{name}"), ENTER)?;
        chat.see(20.0, &format!("half-{name}"))?;
    } else {
        chat = half_answer(&trial, &format!("-{name}"), name)?;
    }
    if let Some(key) = second {
        trial.submit(&mut chat, &format!("then-{name}"), key)?;
        pause(1.5);
    }
    let chat = client_stays.then_some(chat); // otherwise the client dies here
    let (before, old) = (trial.provider.log().len(), trial.only(Role::Session)?);
    let killed = Instant::now();
    kill(old);
    let restarted = until(60.0, || with_role(Role::Session).iter().any(|process| process.pid != old));
    let restart_ms = killed.elapsed().as_millis() as u64;
    trial.provider.wait(20.0, |log| log.len() > before);
    pause(8.0);
    let shown = |request: &Request| -> Vec<String> {
        let marked = messages(request).iter().filter(|message| message["role"] != "system").map(|message| format!("{}: {}", message["role"].as_str().unwrap_or("?"), message["tool_calls"].get(0).and_then(|v| v["function"]["arguments"].as_str()).map_or(text_of(message), Into::into)));
        marked.filter(|line| line.contains(name)).collect()
    };
    let later: Vec<Value> = trial.provider.log().iter().skip(before).map(|request| json!({"after_kill_ms": ms(killed, request.at), "conversation": shown(request)})).collect();
    let screen = chat.map(|chat| compact(&chat.text()));
    Ok(json!({"session_restarted": restarted, "restart_ms": restart_ms, "later_requests": later,
        "half_answer_still_on_screen": screen.as_ref().map(|text| text.contains(&format!("half-{name}"))), "screen": screen}))
}

fn bounded_recovery(trials: &Value, restarts: usize, opens: bool, sent_again: usize) -> bool {
    let interrupted = trials["nothing_queued"]["screen"].as_str().is_some_and(|s|
        s.lines().any(|line| line.trim().eq_ignore_ascii_case("[interrupted]")));
    let quiet = ["nothing_queued", "after_a_cell", "nothing_queued_no_client"].iter()
        .all(|&case| trials[case]["later_requests"].as_array().is_some_and(Vec::is_empty));
    let restarted = trials.as_object().is_some_and(|cases| cases.len() == 6 &&
        cases.values().all(|case| case["session_restarted"] == true));
    interrupted && quiet && restarted && (1..=5).contains(&restarts) && opens && sent_again == 0
}

fn row47() -> Seen {
    let trials = json!({
        "nothing_queued": crash("47a", None, false, true)?,
        "follow_up_queued": crash("47b", Some(FOLLOW_UP), false, true)?,
        "steering_queued": crash("47c", Some(ENTER), false, true)?,
        "after_a_cell": crash("47d", None, true, true)?,
        "nothing_queued_no_client": crash("47f", None, false, false)?,
        "follow_up_queued_no_client": crash("47g", Some(FOLLOW_UP), false, false)?,
    });
    // The last message of each later request is the prompt that ran.
    let ran = |trial: &str| -> Vec<String> {
        let requests = trials[trial]["later_requests"].as_array().cloned().unwrap_or_default();
        requests.iter().map(|request| request["conversation"].as_array().and_then(|lines| lines.last()?.as_str()).unwrap_or("nothing").to_string()).collect()
    };
    // A session that dies at every start.
    let trial = Trial::new("row47e", json!({}));
    let chat = half_answer(&trial, "47e", "hold47e")?;
    let (mut killed, mut starts, first) = (std::collections::BTreeSet::new(), vec![], Instant::now());
    let mut last = first;
    while last.elapsed() < Duration::from_secs(45) && killed.len() < 40 {
        for process in with_role(Role::Session) {
            kill(process.pid);
            if killed.insert(process.pid) {
                last = Instant::now();
                starts.push(ms(first, last));
            }
        }
        pause(0.005);
    }
    let (restarts, took) = (killed.len().checked_sub(1).ok_or("no session killed")?, ms(first, last));
    let (stale, listed, before) = (compact(&chat.text()), trial.product.list().len(), trial.provider.log().len());
    drop(chat);
    // Can the user go on with this session?
    let file = trial.product.session_files().pop().ok_or("no session file")?;
    let again = trial.product.resume(&file.to_string_lossy())?;
    let opens = again.see(30.0, "ask47e").is_ok();
    pause(8.0);
    let sent_again = trial.provider.log().len().checked_sub(before).ok_or("provider log shrank")?;
    let queued_ran = ran("follow_up_queued") == ["user: then-47b"] && ran("steering_queued") == ["user: then-47c"] && ran("follow_up_queued_no_client") == ["user: then-47g"];
    let summary = format!("Prompts that ran again by themselves: with nothing queued {:?}; with a follow-up queued {:?}; with steering queued {:?}; after a finished cell {:?}; with no client open {:?} and, with a follow-up queued, {:?}. Killed at every start, the session was restarted {restarts} times in {took} ms, then no more for 45 s; opened by hand after that: {opens}, and its prompt was sent again {sent_again} times",
        ran("nothing_queued"), ran("follow_up_queued"), ran("steering_queued"), ran("after_a_cell"), ran("nothing_queued_no_client"), ran("follow_up_queued_no_client"));
    let recovered = bounded_recovery(&trials, restarts, opens, sent_again);
    Ok((queued_ran && recovered, summary, json!({"trials": trials, "queued_once": queued_ran, "bounded_recovery": recovered, "crash_loop": {"restarts": restarts, "kills_at_ms": starts, "sessions_listed_after": listed, "attached_screen_after": stale, "opens_again": opens,
        "requests_after_opening": sent_again, "screen_after_opening": compact(&again.text())}})))
}

fn row25() -> Seen {
    let trial = Trial::new("row25", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.cell(&mut chat, "ask25a", "import socket\nkept25 = 4100\nsock25 = socket.socket()\nprint('SET')")?;
    pause(5.0);
    let file = trial.product.session_files().pop().ok_or("no session file")?;
    let (session, python) = (trial.only(Role::Session)?, trial.only(Role::Python)?);
    kill(python);
    kill(session);
    drop(chat);
    until(10.0, || !alive(session) && !alive(python));
    let before = trial.provider.log().len();
    let mut chat = trial.product.resume(&file.to_string_lossy())?;
    chat.see(30.0, "ask25a-answered")?;
    pause(3.0);
    let repeated = trial.provider.log().len().checked_sub(before).ok_or("provider log shrank")?;
    let result = trial.cell(&mut chat, "ask25b", "print('KEPT', globals().get('kept25'), 'SOCK', globals().get('sock25'))")?;
    // What the model is told about its variables, apart from the output of its own cells.
    let told: Vec<String> = messages(&trial.after("ask25b", 1)?).iter().filter(|message| message["role"] == "user").map(text_of).filter(|text| text.contains("kept25") || text.contains("sock25")).collect();
    let named = told.iter().any(|text| text.contains("sock25") &&
        ["skipped", "missing", "not restored", "could not"].iter().any(|s| text.to_lowercase().contains(s)));
    Ok((result.contains("KEPT 4100 SOCK None") && named && repeated == 0, format!("The new cell printed {result:?}. The model was told that the socket is gone: {named}. The finished prompt ran again {repeated} times"),
        json!({"result": result, "told": told, "requests_before_the_next_prompt": repeated})))
}

fn row26() -> Seen {
    let trial = Trial::new("row26", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.cell(&mut chat, "ask26a", "before26 = 1\nprint('SET')")?;
    pause(3.0);
    let died = trial.cell(&mut chat, "ask26b", "import os, signal\nos.kill(os.getpid(), signal.SIGKILL)")?;
    let next = trial.cell(&mut chat, "ask26c", "print('ALIVE26', 'before26' in globals())")?;
    let error = ["error", "died", "exit", "killed", "shut down", "restart"].iter().any(|word| died.to_lowercase().contains(word));
    Ok((error && next.contains("ALIVE26"), format!("The model got {:?}; the next cell gave {next:?}", short(&died)), json!({"died": died, "next": next})))
}

fn complete_history(messages: &[Value], prompt: &str) -> bool {
    let expected = [("user", "ask33a"), ("assistant", "old-answer33"), ("user", "ask33b"),
                    ("assistant", "ask33b-answered"), ("user", "ask33c")];
    let Some(end) = expected.iter().position(|entry| *entry == ("user", prompt)) else { return false; };
    let actual = messages.iter().map(|m| (m["role"].as_str().unwrap_or(""), text_of(m)))
        .filter(|(role, text)| !matches!(*role, "system" | "developer")
            && !(*role == "user" && text.starts_with("[harness-digest]\n") && text.trim_end().ends_with("</harness_state>")));
    actual.eq(expected.into_iter().take(end + 1).map(|(role, text)| (role, text.to_string())))
}

fn row33() -> Seen {
    let trial = Trial::new("row33", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.provider.on("ask33a", vec![say("old-answer33")]);
    trial.submit(&mut chat, "ask33a", ENTER)?;
    chat.see(20.0, "old-answer33")?;
    chat.send(QUIT);
    chat.exit(10.0).ok_or("the UI did not quit")?;
    trial.product.shutdown()?;
    let file = trial.product.session_files().pop().ok_or("no session file")?.canonicalize().map_err(|e| e.to_string())?;
    let id = file.file_stem().unwrap_or_default().to_string_lossy().to_string();
    let mut histories = vec![];
    if !complete_history(messages(&trial.after("ask33a", 0)?), "ask33a") { return Err("invalid first turn".into()); }
    for (how, prompt) in [(id, "ask33b"), (file.to_string_lossy().to_string(), "ask33c")] {
        let mut chat = trial.product.resume(&how)?;
        chat.see(30.0, "old-answer33")?;
        trial.provider.on(prompt, vec![say(&format!("{prompt}-answered"))]);
        trial.submit(&mut chat, prompt, ENTER)?;
        chat.see(20.0, &format!("{prompt}-answered"))?;
        histories.push(complete_history(messages(&trial.after(prompt, 0)?), prompt));
        chat.send(QUIT);
        chat.exit(10.0).ok_or("resumed UI did not quit")?;
        trial.product.shutdown()?;
    }
    let files = trial.product.session_files().len();
    if trial.provider.log().len() != 3 { return Err("expected exactly three turns".into()); }
    Ok((histories == [true, true] && files == 1, format!("Old answer visible on both resumes. Ordered histories by ID and path: {histories:?}. Session files: {files}"), json!({"full_history": histories, "session_files": files})))
}

fn row45() -> Seen {
    let trial = Trial::new("row45", json!({}));
    let mut first = trial.product.new_chat()?;
    let second = trial.product.attach(&trial.session()?)?;
    second.see(30.0, crate::prime::READY)?;
    trial.provider.on("ask45", vec![say("part45 "), Part::Sleep(500), say("answer45")]);
    trial.submit(&mut first, "ask45", ENTER)?;
    first.see(20.0, "part45 answer45")?;
    second.wait(20.0, |text| text.contains("ask45") && text.contains("part45 answer45"))?;
    let requests = trial.provider.log().len();
    Ok((requests == 1, format!("Both screens show the prompt and the answer; the provider saw {requests} request"), json!({"requests": requests})))
}

fn row51() -> Seen {
    let trial = Trial::new("row51", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.provider.on("TASK51", vec![Part::Hold("never")]);
    let result = trial.cell(&mut chat, "ask51", "h = bash('sleep 302')\nk = await rlm.spawn('TASK51', name='kid51')\nprint('PID', h.pid)")?;
    trial.provider.wait_for("TASK51", 20.0).ok_or("the child never asked")?;
    let job = *numbers(&result, "PID").first().ok_or("no job")?;
    // A second chat, stopped by its id, must not take the first one or its child with it.
    let ids = || -> std::collections::BTreeSet<String> { trial.product.list().iter().filter_map(|session| Some(session["activeSessionId"].as_str()?.into())).collect() };
    let (known, workers) = (ids(), with_role(Role::Session).len());
    let second = trial.product.new_chat()?;
    let id = ids().difference(&known).next().cloned().ok_or("the second chat is not listed")?;
    trial.product.stop(&id)?;
    let stopped = until(15.0, || ids() == known && with_role(Role::Session).len() == workers);
    drop(second);
    let before = processes().iter().filter(|process| process.role != Role::Other).count();
    let start = Instant::now();
    let output = trial.product.shutdown()?;
    let ours = || processes().into_iter().filter(|process| matches!(process.role, Role::Door | Role::Session | Role::Python)).collect::<Vec<_>>();
    let gone = within(start, 15, || ours().is_empty() && !alive(job));
    let took = start.elapsed().as_millis();
    // The open client could start the service again.
    pause(5.0);
    let back = ours().len();
    let clients = with_role(Role::Ui).len();
    Ok((stopped && gone && back == 0, format!("The stopped session ended and the others stayed: {stopped}. {before} processes before the shutdown. Services, sessions, Pythons and jobs were gone after {took} ms: {gone}; 5 s later {back} were running again, and {clients} client was still open"),
        json!({"stopped_one": stopped, "before": before, "after_5s": ours().iter().map(|process| process.command.clone()).collect::<Vec<_>>(), "job_alive": alive(job), "ms": took as u64,
            "exit": output.status.code(), "clients_after": clients, "screen": compact(&chat.text())})))
}

fn rejected_print(bad: &std::process::ExitStatus, requests: &[Request]) -> bool {
    matches!(bad.code(), Some(code) if code != 0 && code != 124)
        && matches!(requests, [r] if r.rule.as_deref() == Some("BAD57") && r.failure_status == Some(400)
            && matches!(r.ended, Some((_, false))))
}

fn row57() -> Seen {
    let trial = Trial::new("row57", json!({}));
    std::fs::write(trial.product.project.join("note.txt"), "FILE57").map_err(|error| error.to_string())?;
    trial.provider.on("PROMPT57", vec![Part::Hold("hold57"), say("only-answer57")]);
    let (good, during) = std::thread::scope(|scope| {
        let run = scope.spawn(|| trial.product.print("PROMPT57", &["@note.txt"], Some("PIPED57")));
        until(20.0, || run.is_finished() || !trial.provider.with("PROMPT57").is_empty());
        let during: Vec<String> = processes().iter().filter(|process| process.role != Role::Other).map(|process| format!("{:?}", process.role)).collect();
        trial.provider.release("hold57");
        (run.join(), during)
    });
    let good = good.map_err(|_| "print worker failed")??;
    let request = trial.provider.with("PROMPT57").into_iter().next().ok_or(format!("no request; stderr: {}", String::from_utf8_lossy(&good.stderr)))?;
    let inputs: Vec<bool> = ["PROMPT57", "FILE57", "PIPED57"].iter().map(|word| request.tail.contains(word)).collect();
    trial.provider.on("BAD57", vec![Part::Fail(400, "")]);
    let bad = trial.product.print("BAD57", &[], None)?;
    trial.provider.wait(0.25, |log| log.iter().any(|r| r.rule.as_deref() == Some("BAD57") && r.ended.is_some()));
    let failures = trial.provider.with("BAD57");
    // -1 stands for a program that a signal ended.
    let (out, code, bad_code) = (String::from_utf8_lossy(&good.stdout).to_string(), good.status.code().unwrap_or(-1), bad.status.code().unwrap_or(-1));
    let left = processes().iter().filter(|process| process.role != Role::Other).count();
    let pass = out.trim() == "only-answer57" && code == 0 && inputs == [true; 3] && rejected_print(&bad.status, &failures);
    Ok((pass, format!("stdout was {out:?} with exit code {code}; prompt, file and pipe in the request: {inputs:?}. BAD57 exit code {bad_code}. Processes while it ran: {during:?}; left behind: {left}"),
        json!({"stdout": out, "stderr": short(&String::from_utf8_lossy(&good.stderr)), "exit": code, "inputs": inputs, "bad_exit": bad_code, "bad_http": failures.first().and_then(|r| r.failure_status),
            "bad_stderr": short(&String::from_utf8_lossy(&bad.stderr)), "processes_during": during, "processes_left": left})))
}

/// Whether a traced call names an address on another machine.
pub fn leaves_the_machine(call: &str) -> bool {
    call.contains("sa_family=AF_INET") && !call.contains("inet_addr(\"127.") && !call.contains("\"::1\"")
}

fn row66() -> Seen {
    if Command::new("strace").arg("-V").output().is_err() {
        return Err("missing connection evidence: strace is not installed".into());
    }
    let trial = Trial::new("row66", json!({}));
    let trace = trial.product.root.join("trace");
    let mut chat = trial.product.traced_chat(&trace)?;
    chat.see(60.0, crate::prime::READY)?;
    let result = trial.cell(&mut chat, "ask66", "print((await bash('echo RAN66')).output)")?;
    chat.send(QUIT);
    chat.exit(20.0);
    trial.product.shutdown()?;
    let trace = std::fs::read_to_string(&trace).map_err(|error| error.to_string())?;
    let calls: Vec<&str> = trace.lines().filter(|line| line.contains("sa_family=")).collect();
    let outside: Vec<&&str> = calls.iter().filter(|line| leaves_the_machine(line)).collect();
    // The provider itself is a connection to loopback, so the trace must hold at least that one.
    let loopback = calls.iter().filter(|line| line.contains("inet_addr(\"127.")).count();
    Ok((result.contains("RAN66") && outside.is_empty() && loopback > 0, format!("A full turn with a tool made {} connections: {loopback} to loopback and {} to another machine", calls.len(), outside.len()),
        json!({"connections": calls.len(), "loopback": loopback, "outside": outside.iter().take(10).collect::<Vec<_>>()})))
}

/// Consume unchanged lines once and exempt only the product's status row.
fn exact_answer(before: &str, screen: &str, prompt: &str, whole: &str) -> bool {
    fn lines<'a>(before: &str, text: &'a str) -> Vec<&'a str> {
        let status = crate::prime::status_row(before, text);
        text.lines().map(str::trim).enumerate().filter_map(|(i, s)| (Some(i) != status && !s.is_empty()).then_some(s)).collect()
    }
    if before.lines().count() == 36 && crate::prime::status_row(before, screen).is_none() { return false; }
    #[cfg(feature = "codedive")]
    if before.lines().count() == 36 {
        return screen.lines().nth(1).and_then(|s| s.strip_prefix("› ")) == Some(prompt)
            && screen.lines().skip(2).take(33).map(str::trim).filter(|s| !s.is_empty()).eq([whole]);
    }
    let (mut old, mut new) = (lines(before, before), lines(before, screen));
    new.retain(|line| match old.iter().position(|known| known == line) { Some(i) => { old.remove(i); false }, None => true });
    new == [whole] || (crate::prime::ECHOES_PROMPT_IN_NEW_LINES && new == [prompt, whole])
}

fn stream_delays(sent: &[Instant], seen: &[Instant]) -> Result<Vec<i64>, String> {
    // Each pair is a write and its following pause. A word cannot precede the previous pause.
    if sent.len() != 40 || seen.len() != 20 { return Err("incomplete stream evidence".into()); }
    let writes = sent.iter().step_by(2);
    if seen.iter().skip(1).zip(sent.iter().skip(1).step_by(2)).any(|(shown, pause)| shown < pause) {
        return Err("word appeared before transmission".into());
    }
    if seen.iter().zip(writes.clone().skip(3)).any(|(shown, later)| shown >= later) {
        return Err("a chunk arrived late".into());
    }
    Ok(writes.zip(seen).map(|(&sent, &shown)| ms(sent, shown)).collect())
}

fn row4() -> Seen {
    let trial = Trial::new("row4", json!({}));
    let mut chat = trial.product.new_chat()?;
    let before = chat.text();
    let words: Vec<_> = (0..20).map(|k| format!("w{k:02}")).collect();
    trial.provider.on("ask4", words.iter().flat_map(|word| [say(&format!("{word} ")), Part::Sleep(200)]).collect());
    trial.submit(&mut chat, "ask4", ENTER)?;
    let seen = words.iter().map(|word| chat.see(20.0, word)).collect::<Result<Vec<_>, _>>()?;
    if !trial.provider.wait(2.0, |log| log.first().is_some_and(|r| r.ended.is_some())) {
        return Err("stream did not finish".into());
    }
    let log = trial.provider.log();
    let [reply] = log.as_slice() else { return Err("expected one streaming request".into()); };
    if reply.rule.as_deref() != Some("ask4") || !matches!(reply.ended, Some((_, false))) { return Err("incomplete answer".into()); }
    let delays = stream_delays(&reply.sent, &seen)?;
    let whole = words.join(" ");
    let exact = |screen: &str| exact_answer(&before, screen, "ask4", &whole);
    let settled = chat.wait(2.0, exact).is_ok(); // Prime may still show Writing after DONE.
    pause(0.25); // Check again for late output after the first exact frame.
    let equal = settled && chat.wait(0.0, exact).is_ok();
    Ok((equal, format!("All chunks arrived in time. Exact final answer: {equal}"), json!({"delays_ms": delays, "exact": equal})))
}

fn row5() -> Seen {
    let trial = Trial::new("row5", json!({}));
    let mut chat = half_answer(&trial, "5", "hold5")?;
    trial.provider.on("steer5", vec![say("steered5")]);
    trial.provider.on("follow5", vec![say("followed5")]);
    trial.submit(&mut chat, "follow5", FOLLOW_UP)?;
    pause(0.5);
    trial.submit(&mut chat, "steer5", ENTER)?;
    pause(0.5);
    trial.provider.release("hold5");
    chat.see(30.0, "followed5")?;
    let tails: Vec<String> = trial.provider.log().iter().map(|request| request.tail.lines().last().unwrap_or("").to_string()).collect();
    let place = |word: &str| tails.iter().position(|tail| tail.contains(word));
    let once = |word: &str| tails.iter().filter(|tail| tail.contains(word)).count() == 1;
    let good = place("steer5") < place("follow5") && place("steer5").is_some() && once("steer5") && once("follow5");
    Ok((good, format!("The follow-up was typed first. New text per request: {tails:?}"), json!({"requests": tails})))
}

fn active_stream(log: &[Request], rule: &str) -> Result<usize, String> {
    let mut indices = log.iter().enumerate().filter(|(_, r)| r.rule.as_deref() == Some(rule));
    match (indices.next(), indices.next()) {
        (Some((i, r)), None) if r.ended.is_none() && r.sent.len() == 2 => Ok(i),
        _ => Err(format!("expected one open {rule} stream after two parts")),
    }
}

fn stop_delay(pressed: Instant, request: &Request) -> Option<Duration> {
    let (closed, disconnected) = request.ended?;
    let elapsed = closed.checked_duration_since(pressed)?;
    (disconnected && elapsed < Duration::from_secs(1)).then_some(elapsed)
}

fn stopped_history(request: &Request) -> bool {
    let turns: Vec<_> = messages(request).iter()
        .filter(|m| matches!(m["role"].as_str(), Some("user" | "assistant")))
        .map(|m| (m["role"].as_str().unwrap_or_default(), text_of(m))).collect();
    turns.ends_with(&[("user", "ask6".into()), ("assistant", "first-6 half-6 ".into()), ("user", "next6".into())])
}

fn row6() -> Seen {
    let trial = Trial::new("row6", json!({}));
    let mut chat = half_answer(&trial, "6", "hold6")?;
    let active = active_stream(&trial.provider.log(), "ask6")?;
    let pressed = Instant::now();
    trial.product.stop_turn(&mut chat);
    if !trial.provider.wait(2.0, |log| log[active].ended.is_some()) {
        return Err("the active provider stream stayed open after Escape".into());
    }
    let stopped = chat.wait(3.0, |s| s.contains("first-6 half-6") &&
        (s.contains("Operation aborted") || s.lines().any(|l| l.trim() == "[incomplete]"))).is_ok();
    trial.provider.on("next6", vec![cell("print('OK6')")]);
    trial.provider.on("OK6", vec![say("next6-answered")]);
    trial.submit(&mut chat, "next6", ENTER)?;
    chat.see(15.0, "next6-answered")?;
    let log = trial.provider.log();
    let [aborted, next, back] = &log[active..] else { return Err("expected one follow-up and one tool reply after stop".into()); };
    let delay = stop_delay(pressed, aborted);
    let history = stopped_history(next);
    let call = format!("call-{}-0", active + 1);
    let matched = next.rule.as_deref() == Some("next6") && next.sent.len() == 1
        && matches!(next.ended, Some((_, false))) && back.rule.as_deref() == Some("OK6")
        && messages(back).last().is_some_and(|m| m["role"] == "tool" && m["tool_call_id"] == call && text_of(m).trim() == "OK6");
    let ms = delay.map(|d| d.as_millis());
    let timing = ms.map_or_else(|| "invalid".to_string(), |d| format!("{d} ms"));
    Ok((delay.is_some() && stopped && history && matched,
        format!("Active disconnect under 1 s: {timing}, marked stopped: {stopped}, partial answer in history: {history}, matching next tool response: {matched}"),
        json!({"active_request":active,"closed_ms":ms,"stopped":stopped,"history":history,"matched_tool":matched,"screen":compact(&chat.text())})))
}

fn row18() -> Seen {
    let trial = Trial::new("row18", json!({}));
    let mut chat = trial.product.new_chat()?;
    let id = |text: &str| text.split_once("(cell ").and_then(|(_, rest)| rest.split_once(')')).map(|(id, _)| id.to_string());
    trial.cell(&mut chat, "ask18a", "import asyncio, time\nkept18 = 7\nprint('SET')")?;
    pause(3.0);
    let polite = trial.cell_with(&mut chat, "ask18b", "try: await asyncio.sleep(60)\nfinally: ended18 = time.time()", json!({"timeout": 1}))?.tail;
    let first = id(&polite).ok_or(format!("no cell id in {polite:?}"))?;
    let after = trial.cell_with(&mut chat, "ask18c", "print('KEPT', globals().get('kept18'), 'ENDED', time.time() - globals().get('ended18', 0))", json!({"stop_cell": first}))?.tail;
    let stubborn = "while True:\n    try: time.sleep(1)\n    except KeyboardInterrupt: pass";
    let rude = trial.cell_with(&mut chat, "ask18d", stubborn, json!({"timeout": 1}))?.tail;
    let second = id(&rude).ok_or(format!("no cell id in {rude:?}"))?;
    let start = Instant::now();
    let lost = trial.cell_with(&mut chat, "ask18e", "print('KEPT', globals().get('kept18'))", json!({"stop_cell": second}))?.tail;
    let took = start.elapsed().as_millis();
    let ended: f64 = after.split_once("ENDED").and_then(|(_, rest)| rest.trim().parse().ok()).unwrap_or(f64::MAX);
    let told = lost.to_lowercase().contains("lost");
    Ok((after.contains("KEPT 7") && ended < 5.0 && told, format!("A waiting cell ended {ended:.3} s before the next cell ran, and an earlier variable was there. For a cell that ignores the stop, {took} ms later the model was told that state was lost: {told}; the earlier variable was in fact still there: {}", lost.contains("KEPT 7")),
        json!({"backgrounded": polite, "after_polite": after, "after_stubborn": lost})))
}

fn row22() -> Seen {
    let trial = Trial::new("row22", json!({}));
    let mut chat = trial.product.new_chat()?;
    let result = trial.cell(&mut chat, "ask22a", "h = bash('i=0; while true; do i=$((i+1)); echo TICK $i; sleep 0.5; done', persistent=True)\nprint('PID', h.pid)")?;
    let pid = *numbers(&result, "PID").first().ok_or_else(|| format!("no persistent shell PID: {}", short(&result)))?;
    let file = trial.product.session_files().pop().ok_or("no session file")?;
    drop(chat);
    trial.product.shutdown()?;
    let survived = alive(pid);
    pause(2.0);
    let mut chat = trial.product.resume(&file.to_string_lossy())?;
    chat.see(30.0, "ask22a-answered")?;
    let code = "from rlm import persistent_shells\nhs = persistent_shells()\nticks = [int(l.split()[1]) for l in hs[0].output().splitlines() if l.startswith('TICK')]\nprint('PID', hs[0].pid)\nprint('GAPS', ticks != list(range(1, len(ticks) + 1)), len(ticks))\nhs[0].kill()";
    let again = trial.cell(&mut chat, "ask22b", code)?;
    let killed = until(8.0, || !alive(pid));
    if !killed {
        kill(pid);
    }
    let good = survived && numbers(&again, "PID") == [pid] && again.contains("GAPS False") && killed;
    Ok((good, format!("The shell was alive after the shutdown: {survived}. The new session's cell printed {again:?}. The kill ended it: {killed}"), json!({"survived": survived, "again": again, "killed": killed})))
}

// A child commits its letter before it reports the tool result. Its
// provider request and the parent's wake request may arrive in either order.
fn mail_observed(log: &[Request], notice: &str) -> bool {
    let observed = |rule: &str, prompt: &str, role: &str| log.iter().any(|r| {
        let rows = messages(r);
        r.rule.as_deref() == Some(rule)
            && rows.iter().any(|m| m["role"] == "user" && text_of(m).contains(prompt))
            && rows.last().is_some_and(|m| m["role"] == role && text_of(m).contains(rule))
    });
    observed("deliveryStatus", "TASK31", "tool") && observed(notice, "ask31", "user")
}

// The provider records a route only for POST. It can still match a
// scripted rule against another method's body.
const CHAT_ROUTE: &str = "/v1/chat/completions";

fn check_mail_wake(receipt: &Request, wake: &Request, screen: Instant) -> Result<(), String> {
    if receipt.route != CHAT_ROUTE || wake.route != CHAT_ROUTE {
        return Err("expected chat completion POSTs for both receipt and wake".into());
    }
    if receipt.ended.is_some_and(|(end, _)| end <= screen) {
        return Err("child receipt stream ended before the parent wake appeared".into());
    }
    // Rule matching omits system and developer messages. The model sees them.
    if wake.rule.as_deref() == Some("inbox") && wake.body["messages"].to_string().contains("PING31") {
        return Err("pull notification included the unread message".into());
    }
    Ok(())
}

// Only the result of the read issued after resume can establish that the
// letter survived. A new user notification may share the very same POST.
fn mail_read(log: &[Request], reply: &Request) -> Result<String, String> {
    let index = log.iter().position(|r| r.rule.as_deref() == Some("later31"))
        .ok_or("missing resumed inbox read")?;
    if log[index].route != CHAT_ROUTE || reply.route != CHAT_ROUTE {
        return Err("expected chat completion POSTs for the resumed read".into());
    }
    let call = format!("call-{index}-0");
    let mut results = messages(reply).iter().filter(|m| m["role"] == "tool" && m["tool_call_id"] == call);
    let text = text_of(results.next().ok_or("missing inbox tool result")?);
    if results.next().is_some() { return Err("duplicate inbox tool result".into()); }
    Ok(text)
}

fn has_unread_letter(text: &str) -> bool {
    // The fixture sends one letter. Prime includes a sender heading and
    // Codedive may append a variable restoration report on a separate line.
    let item = text.lines().next().and_then(|s| s.strip_prefix("UNREAD ['"))
        .and_then(|s| s.strip_suffix("']"));
    matches!(item, Some("PING31" | r"[agent-message from child:kid31]\n\nPING31"))
}

fn mail_parent(data: &str) -> bool {
    let mut asked = false;
    for line in data.lines() {
        let Ok(row) = serde_json::from_str::<Value>(line) else { return false };
        let m = &row["message"];
        if m["role"] == "user" && text_of(m).trim() == "ask31" { asked = true; }
        if asked && m["role"] == "assistant" && text_of(m).trim() == "woken31" { return true; }
    }
    false
}

fn row31() -> Seen {
    // A child messages the idle parent and keeps working. The parent's answer to `notice` is "woken31".
    let ping = |name: &str, settings: Value, notice: &str| -> Result<(Trial, Term, Request, i64), String> {
        let trial = Trial::new(name, settings);
        let mut chat = trial.product.new_chat()?;
        trial.provider.on("ask31", vec![cell("k = await rlm.spawn('TASK31', name='kid31')\nprint('SPAWNED31')")]);
        trial.provider.on("SPAWNED31", vec![say("idle31")]);
        trial.provider.on("TASK31", vec![Part::Sleep(1500), cell("print(await agent_message.send('PING31', receiver_role='parent'))")]);
        trial.provider.on("deliveryStatus", vec![Part::Hold("kid31")]);
        trial.provider.on(notice, vec![say("woken31")]);
        trial.submit(&mut chat, "ask31", ENTER)?;
        chat.see(20.0, "idle31")?;
        let deadline = Instant::now() + Duration::from_secs(60);
        let screen = chat.see(60.0, "woken31")?;
        let remaining = deadline.saturating_duration_since(Instant::now()).as_secs_f64();
        if !trial.provider.wait(remaining, |log| mail_observed(log, notice)) {
            return Err("missing child delivery receipt or parent wake request".into());
        }
        let (sent, woken) = (trial.after("deliveryStatus", 0)?, trial.after(notice, 0)?);
        check_mail_wake(&sent, &woken, screen)?;
        let delay = ms(sent.at, woken.at);
        Ok((trial, chat, woken, delay))
    };
    let (trial, chat, woken, delay) = ping("row31a", json!({}), "PING31")?;
    drop((chat, trial));
    // In pull mode the parent gets a short notice; here it does not read the message before a restart.
    let (trial, chat, short_notice, _) = ping("row31b", json!({"agentInbox": {"mode": "pull"}}), "inbox")?;
    drop(chat);
    if !trial.product.shutdown()?.status.success() { return Err("manager shutdown failed".into()); }
    let files: Vec<_> = trial.product.session_files().into_iter().filter(|path| {
        std::fs::read_to_string(path).is_ok_and(|data| mail_parent(&data))
    }).collect();
    let [file] = files.as_slice() else { return Err("expected exactly one saved parent conversation".into()) };
    let mut chat = trial.product.resume(&file.to_string_lossy())?;
    chat.see(30.0, "woken31")?;
    let reply = trial.cell_with(&mut chat, "later31", "print('UNREAD', [m.text for m in await rlm.inbox.read()])", json!({}))?;
    let unread = mail_read(&trial.provider.log(), &reply)?;
    let found = has_unread_letter(&unread);
    Ok((found, format!("The idle parent woke while the child was still working. Parent wake POST minus child receipt POST was {delay} ms. A message that was not read before a restart was there after it: {found}"),
        json!({"wake_ms": delay, "wake_reference": "parent_post_minus_child_receipt_post", "text": short(&woken.tail), "short_notice": short_notice.tail, "after_restart": unread})))
}

fn retry_pair<'a>(requests: &'a [Request], rule: &str) -> Result<(i64, &'a Request), String> {
    match requests {
        [a, b] if [a, b].iter().all(|r| r.rule.as_deref() == Some(rule) && !r.sent.is_empty())
            && a.failure_status == (rule != "cut54").then_some(429) && b.failure_status.is_none()
            => Ok((ms(a.at, b.at), b)),
        _ => Err(format!("expected two matching scripted requests for {rule}, saw {}", requests.len())),
    }
}

fn retry_delays(short_ms: i64, long_ms: i64) -> bool {
    short_ms >= 1000 && (5000..8000).contains(&long_ms)
}

fn row54() -> Seen {
    let trial = Trial::new("row54", json!({}));
    let mut chat = trial.product.new_chat()?;
    trial.provider.on("busy54", vec![Part::Fail(429, "Retry-After: 1\r\n")]);
    trial.provider.on("busy54", vec![say("healed54")]);
    trial.submit(&mut chat, "busy54", ENTER)?;
    chat.see(30.0, "healed54")?;
    let busy = trial.provider.with("busy54");
    let (gap, _) = retry_pair(&busy, "busy54")?;
    // Longer than the product's own first delay (2 s), so ignoring the header would show. Prime spreads every wait by 20 % both ways.
    trial.provider.on("slow54", vec![Part::Fail(429, "Retry-After: 5\r\n")]);
    trial.provider.on("slow54", vec![say("later54")]);
    trial.submit(&mut chat, "slow54", ENTER)?;
    chat.see(30.0, "later54")?;
    let slow = trial.provider.with("slow54");
    let (slow_gap, _) = retry_pair(&slow, "slow54")?;
    trial.provider.on("cut54", vec![say("lost-half54 "), Part::Cut]);
    trial.provider.on("cut54", vec![say("whole54")]);
    trial.submit(&mut chat, "cut54", ENTER)?;
    chat.see(60.0, "whole54")?;
    pause(1.0);
    let (cuts, screen) = (trial.provider.with("cut54"), chat.text());
    let (cut_gap, retry) = retry_pair(&cuts, "cut54")?;
    let resent_half = messages(retry).iter().any(|message| text_of(message).contains("lost-half54"));
    trial.provider.on("bad54", vec![Part::Fail(400, "")]);
    trial.submit(&mut chat, "bad54", ENTER)?;
    pause(8.0);
    let bad = trial.provider.with("bad54");
    let rejected = matches!(bad.as_slice(), [one] if one.rule.as_deref() == Some("bad54") &&
        one.failure_status == Some(400) && !one.sent.is_empty());
    let good = retry_delays(gap, slow_gap) && !resent_half && screen.matches("whole54").count() == 1 && rejected;
    Ok((good, format!("429 with a wait of 1 s: {} requests {gap} ms apart; with 5 s: {slow_gap} ms apart. Cut stream: {} requests {cut_gap} ms apart, the text once: {}, the lost half still shown: {}. 400: {} request in 8 s",
        busy.len(), cuts.len(), screen.matches("whole54").count() == 1, screen.contains("lost-half54"), bad.len()),
        json!({"retry_after_1_gap_ms": gap, "retry_after_5_gap_ms": slow_gap, "cut_gap_ms": cut_gap, "lost_half_sent_to_the_model": resent_half, "bad_requests": bad.len(), "sent_400":rejected, "screen": compact(&chat.text())})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_requires_every_requested_row_before_trials() {
        let registered = select(&[]).unwrap();
        let ids = registered.iter().map(|r| r.0).collect::<std::collections::BTreeSet<_>>();
        assert_eq!(registered.len(), 67);
        assert!(registered.iter().map(|r| r.0).eq(1..=67));
        assert_eq!(ids.len(), registered.len());
        assert!(ids.iter().all(|id| (1..=67).contains(id)));
        assert_eq!(select(&[4]).unwrap().iter().map(|r| r.0).collect::<Vec<_>>(), [4]);
        for rows in [&[0][..], &[0, 4], &[4, 0]] {
            assert_eq!(select(rows).unwrap_err(), [0]);
        }
        assert_eq!(select(&[0, 4, 68]).unwrap_err(), [0, 68]);
    }

    fn response(rule: &str) -> Request {
        let at = Instant::now();
        Request { at, route: String::new(), transport: "http/1.1", media: Default::default(), marker_header: false, body: Value::Null, rule: Some(rule.into()), tail: rule.into(),
            sent: vec![at], failure_status: Some(400), ended: Some((at, false)) }
    }

    #[test]
    fn mail_evidence_requires_both_conversations_in_either_order() {
        let mut receipt = response("deliveryStatus");
        receipt.body = json!({"messages":[{"role":"user","content":"TASK31"},
            {"role":"tool","content":"deliveryStatus queued"}]});
        let mut wake = response("PING31");
        wake.body = json!({"messages":[{"role":"user","content":"ask31"},
            {"role":"user","content":[{"text":"Message from child\nPING31"}]}]});
        assert!(!mail_observed(&[wake.clone()], "PING31"));
        assert!(!mail_observed(&[receipt.clone()], "PING31"));
        assert!(mail_observed(&[wake.clone(), receipt.clone()], "PING31"));
        assert!(mail_observed(&[receipt.clone(), wake.clone()], "PING31"));
        assert!(!mail_observed(&[receipt.clone(), wake.clone()], "inbox"));
        receipt.body["messages"][0]["content"] = json!("ask31");
        assert!(!mail_observed(&[receipt.clone(), wake.clone()], "PING31"));
        receipt.body["messages"][0]["content"] = json!("TASK31");
        wake.body["messages"][1]["role"] = json!("assistant");
        assert!(!mail_observed(&[receipt, wake], "PING31"));
    }

    #[test]
    fn wake_requires_a_live_sender_and_pull_hides_the_message() {
        let mut receipt = response("deliveryStatus");
        receipt.route = CHAT_ROUTE.into();
        let screen = receipt.at + Duration::from_secs(1);
        let mut wake = response("inbox");
        wake.route = CHAT_ROUTE.into();
        wake.body = json!({"messages":[{"role":"user","content":"New mail in your inbox"}]});
        receipt.ended = Some((receipt.at, true));
        assert!(check_mail_wake(&receipt, &wake, screen).is_err());
        receipt.ended = Some((screen + Duration::from_secs(1), true));
        assert!(check_mail_wake(&receipt, &wake, screen).is_ok());
        receipt.ended = None;
        wake.body["messages"][0]["content"] = json!("New mail in your inbox: PING31");
        assert!(check_mail_wake(&receipt, &wake, screen).is_err());
        wake.rule = Some("PING31".into());
        assert!(check_mail_wake(&receipt, &wake, screen).is_ok());
        wake.rule = Some("inbox".into());
        wake.body = json!({"messages":[{"role":"developer","content":"Unread letter: PING31"},
            {"role":"user","content":"New mail in your inbox"}]});
        assert!(check_mail_wake(&receipt, &wake, screen).is_err());
    }

    #[test]
    fn both_mail_requests_must_be_chat_posts() {
        let mut receipt = response("deliveryStatus");
        receipt.ended = None;
        let mut wake = response("inbox");
        let screen = Instant::now();
        for (child, parent) in [("", CHAT_ROUTE), (CHAT_ROUTE, ""), ("/other", CHAT_ROUTE), (CHAT_ROUTE, "/other")] {
            receipt.route = child.into();
            wake.route = parent.into();
            assert!(check_mail_wake(&receipt, &wake, screen).is_err());
        }
    }

    #[test]
    fn unread_letter_belongs_to_the_resumed_inbox_call() {
        let mut read = response("later31");
        read.route = CHAT_ROUTE.into();
        let log = [response("ask31"), read];
        let mut reply = response("");
        reply.route = CHAT_ROUTE.into();
        reply.body = json!({"messages":[
            {"role":"tool","tool_call_id":"call-1-0","content":"UNREAD []"},
            {"role":"user","content":"Message from child: PING31"}]});
        let saved = |r: &Request| has_unread_letter(&mail_read(&log, r).unwrap());
        assert!(!saved(&reply));
        for wrong in ["UNREAD ['PING310']", "UNREAD []\nPING31", "UNREAD ['not PING31']"] {
            reply.body["messages"][0]["content"] = json!(wrong);
            assert!(!saved(&reply));
        }
        for right in ["UNREAD ['PING31']\n\nRestored 0 Python variables.", r"UNREAD ['[agent-message from child:kid31]\n\nPING31']"] {
            reply.body["messages"][0]["content"] = json!(right);
            assert!(saved(&reply));
        }
        reply.body["messages"][0]["tool_call_id"] = json!("call-0-0");
        assert!(mail_read(&log, &reply).is_err());
        reply.body["messages"][0]["tool_call_id"] = json!("call-1-0");
        let duplicate = reply.body["messages"][0].clone();
        reply.body["messages"].as_array_mut().unwrap().push(duplicate);
        assert!(mail_read(&log, &reply).is_err());
    }

    fn depth_log(limit: u32, reason: &str) -> Vec<Request> {
        let mut log = vec![];
        for level in 0..=limit {
            let marker = format!("test30-{level}");
            let mut start = response(&marker);
            start.route = CHAT_ROUTE.into();
            start.failure_status = None;
            start.body = json!({"messages":[{"role":"user","content":marker}]});
            let call = format!("call-{}-0", log.len());
            let line = if level < limit { format!("MADE30 {}", level + 1) }
                else { format!("REFUSED30 {} {reason}", level + 1) };
            let mut reply = response("answer");
            reply.route = CHAT_ROUTE.into();
            reply.body = json!({"messages":[{"role":"assistant","tool_calls":[{"id":call,"function":{"name":"python_repl"}}]}, {"role":"tool", "tool_call_id":call, "content":line}]});
            log.extend([start, reply]);
        }
        log
    }

    #[test]
    fn depth_requires_the_real_limit_not_an_arbitrary_exception() {
        for limit in [2, 3] {
            for reason in [format!("child depth exceeds rlmMaxDepth limit {limit}"),
                format!("RLM recursion depth limit reached (RLM_DEPTH={limit}, RLM_MAX_DEPTH={limit})")] {
                assert_eq!(depth_chain(&depth_log(limit, &reason), "test30", limit).unwrap().len(), limit as usize + 1);
            }
            for reason in ["unable to open session", "permission denied", "child depth exceeds rlmMaxDepth limit 20",
                "RLM recursion depth limit reached (RLM_DEPTH=1, RLM_MAX_DEPTH=2)", "depth limit 3"] {
                assert!(depth_chain(&depth_log(limit, reason), "test30", limit).is_err(), "{reason}");
            }
        }
    }

    #[test]
    fn depth_requires_each_admission_once_and_no_refused_child() {
        let original = depth_log(2, "child depth exceeds rlmMaxDepth limit 2");
        let rejected = |rows: &[Request]| assert!(depth_chain(rows, "test30", 2).is_err());
        for i in 0..original.len() {
            let mut rows = original.clone();
            rows.remove(i);
            rejected(&rows);
            let mut rows = original.clone();
            rows.push(rows[i].clone());
            rejected(&rows);
        }
        for (field, wrong) in [("role", "user"), ("tool_call_id", "call-0-0"), ("content", "REFUSED30 30")] {
            let mut rows = original.clone();
            rows[5].body["messages"][1][field] = json!(wrong);
            rejected(&rows);
        }
        let mut rows = original.clone();
        rows[5].body["messages"].as_array_mut().unwrap().push(json!({"role":"assistant"}));
        rejected(&rows);
        for (idx, path, value) in [
            (0, "/messages/0/role", json!("tool")),
            (1, "/messages/0/tool_calls", json!([])),
            (1, "/messages/0/tool_calls/0/function/name", json!("unrelated")),
            (1, "/messages/0/tool_calls/0/id", json!("call-1-0")),
        ] {
            let mut rows = original.clone();
            *rows[idx].body.pointer_mut(path).unwrap() = value;
            rejected(&rows);
        }
        let mut rows = original.clone();
        rows.swap(0, 2);
        for i in [1, 3] {
            let call = json!(format!("call-{}-0", 3 - i));
            rows[i].body["messages"][0]["tool_calls"][0]["id"] = call.clone();
            rows[i].body["messages"][1]["tool_call_id"] = call;
        }
        rejected(&rows);
        let mut rows = original;
        rows.push(response("test30-3"));
        rejected(&rows);
    }


    #[test]
    fn depth_resume_requires_the_original_exchange_once_in_order() {
        let mut rows = vec![json!({"role":"user","content":"first30-0"}),
            json!({"role":"assistant","content":"settled-first30"}), json!({"role":"user","content":"again30-0"})];
        assert!(depth_history(&rows));
        assert!(!depth_history(&rows[1..]));
        rows.swap(0, 1);
        assert!(!depth_history(&rows));
        rows.swap(0, 1);
        rows.push(rows[0].clone());
        assert!(!depth_history(&rows));
    }

    #[test]
    fn resume_the_parent_that_saved_the_wake_answer() {
        let user = r#"{"message":{"role":"user","content":[{"text":"ask31"}]}}"#;
        let reply = r#"{"message":{"role":"assistant","content":"woken31"}}"#;
        assert!(mail_parent(&format!("{user}\n{reply}\n")));
        assert!(!mail_parent(&format!("{reply}\n{user}\n")));
        assert!(!mail_parent(&format!("{user}\n{reply}").replace("ask31", "TASK31")));
        assert!(!mail_parent(user));
    }

    #[test]
    fn a_successful_reopen_cannot_excuse_replaying_unqueued_prompts() {
        let mut cases = json!({});
        for key in ["nothing_queued", "after_a_cell", "nothing_queued_no_client", "follow_up_queued",
                    "steering_queued", "follow_up_queued_no_client"] {
            cases[key] = json!({"session_restarted":true, "later_requests":[], "screen":"ask-47a\n[interrupted]"});
        }
        assert!(bounded_recovery(&cases, 5, true, 0));
        assert!(!bounded_recovery(&cases, 6, true, 0));
        assert!(!bounded_recovery(&cases, 5, false, 0));
        assert!(!bounded_recovery(&cases, 5, true, 1));
        for key in ["nothing_queued", "after_a_cell", "nothing_queued_no_client"] {
            let mut replay = cases.clone();
            replay[key]["later_requests"] = json!([{"conversation":["user: retry"]}]);
            assert!(!bounded_recovery(&replay, 5, true, 0));
        }
        cases["nothing_queued"]["screen"] = json!("prompt interrupted?\nready>");
        assert!(!bounded_recovery(&cases, 5, true, 0));
    }

    #[test]
    fn stop_belongs_to_the_active_stream_and_requires_an_actual_disconnect() {
        let mut current = response("ask6");
        let now = current.at;
        current.ended = None;
        current.sent.push(now);
        let earlier = response("earlier");
        assert_eq!(active_stream(&[earlier.clone(), current.clone()], "ask6").unwrap(), 1);
        assert!(active_stream(&[current.clone(), current.clone()], "ask6").is_err());
        for (at, disconnected, valid) in [
            (now - Duration::from_micros(1), true, false),
            (now + Duration::from_millis(999), true, true),
            (now + Duration::from_secs(1), true, false),
            (now, false, false),
        ] {
            current.ended = Some((at, disconnected));
            assert!(active_stream(&[current.clone()], "ask6").is_err());
            assert_eq!(stop_delay(now, &current).is_some(), valid);
        }
    }

    #[test]
    fn next_turn_must_include_the_stopped_partial_answer_in_order() {
        let mut request = response("next6");
        request.body = json!({"messages":[{"role":"user","content":"ask6"},
            {"role":"assistant","content":"first-6 half-6 "},{"role":"user","content":"next6"}]});
        assert!(stopped_history(&request));
        for i in 0..3 {
            let mut wrong = request.clone();
            wrong.body["messages"].as_array_mut().unwrap().remove(i);
            assert!(!stopped_history(&wrong));
        }
        request.body["messages"][1]["content"] = json!("first-6 half-6 second-6");
        assert!(!stopped_history(&request));
    }

    #[cfg(feature = "codedive")]
    #[test]
    fn wrong_full_screens_cannot_hide_in_status_or_prompt_rows() {
        let mut rows = vec![""; 36];
        rows[0] = "Codedive  fake-1  context 200000";
        rows[34] = "0 (0%)";
        rows[35] = "ready>";
        let before = crate::prime::frame(rows.join("\n"));
        rows[0] = "110 / 200000 tokens  fake-1";
        rows[1] = "› ask4";
        rows[2] = "one answer";
        rows[34] = "idle";
        let accepts = |lines: &[&str]| exact_answer(&before, &crate::prime::frame(lines.join("\n")), "ask4", "one answer");
        assert!(accepts(&rows));
        let mut misplaced = rows.clone();
        misplaced[1] = "› one answer";
        misplaced[2] = "";
        assert!(!accepts(&misplaced));
        for (i, wrong) in [(0, "110 / 200000 tokens  fake-2"), (0, "110 / 22 tokens  fake-1"),
            (1, "ask4"), (1, "› other"), (2, "one answer extra"), (3, "one answer"), (3, "› ask4"),
            (3, "idle"), (3, "ready>"), (3, "0 (0%)"), (34, "running"), (35, "ready> bogus")] {
            let mut altered = rows.clone();
            altered[i] = wrong;
            assert!(!accepts(&altered), "slot {i}: {wrong}");
        }
    }

    #[test]
    fn row4_rejects_extra_lines_inside_the_model_answer() {
        let whole = (0..20).map(|k| format!("w{k:02}")).collect::<Vec<_>>().join(" ");
        let (baseline, frame) = if PRODUCT == "codedive" {
            ("logo\n\nready>", "logo\nmodel p1 complete\nA\nready>")
        } else { ("logo\n\n\n← manage 0 (0%)", "logo\nask4\nA\n← manage 110 (0%)") };
        let accepts = |answer: &str| exact_answer(baseline, &frame.replace('A', answer), "ask4", &whole);
        assert!(accepts(&whole) && accepts(&format!("  {whole} ")));
        assert!(exact_answer("logo\n>", &format!("logo\n{whole}\n>"), "ask4", &whole));
        for wrong in ["ask4\nA", "AWRONG", "A w19", "A\nw19", "A\nWRONG", "A\n\nWRONG", "WRONG\nA", "WRONG\n\nA", "extra A", "A\nA", "A\nask4", "A\n>", "ask4", "",
            "A\nidle", "A\n0 (0%)", "A\nready>", "A\nmodel p complete", "A\nmodel p1 complete", "A\nmodel p2 complete", "A\n← manage 0 (0%)", "A\n← manage WRONG%)"] {
            assert!(!accepts(&wrong.replace('A', &whole)), "{wrong}");
        }
    }

    #[test]
    fn retry_after_is_a_lower_bound() {
        assert!(retry_delays(1000, 5000));
        for (short, long) in [(999, 5000), (1000, 4124), (1000, 4999), (1000, 8000)] {
            assert!(!retry_delays(short, long));
        }
    }

    #[test]
    fn early_screen_markers_do_not_replace_send_and_retry_evidence() {
        let now = Instant::now();
        let sent: Vec<_> = (0..40).map(|k| now + Duration::from_millis(k)).collect();
        let seen: Vec<_> = sent.iter().step_by(2).copied().collect();
        assert!(stream_delays(&sent, &seen).is_ok());
        for count in 0..40 { assert!(stream_delays(&sent[..count], &seen).is_err()); }
        assert!(stream_delays(&sent, &[now; 20]).is_err());
        assert!(stream_delays(&sent, &[now + Duration::from_secs(1); 20]).is_err());
        for rule in ["busy54","slow54","cut54"] {
            let mut one = response(rule);
            one.failure_status = (rule != "cut54").then_some(429);
            assert!(retry_pair(&[], rule).is_err());
            assert!(retry_pair(std::slice::from_ref(&one), rule).is_err());
            let mut two = one.clone();
            two.failure_status = None;
            assert!(retry_pair(&[one.clone(), two.clone()], rule).is_ok());
            two.sent.clear();
            assert!(retry_pair(&[one, two], rule).is_err());
        }
    }

    #[test]
    fn resumed_history_needs_each_role_and_turn_in_order() {
        let user = |t| json!({"role":"user","content":t});
        let reply = |t| json!({"role":"assistant","content":[{"text":t}]});
        let mut log = vec![user("ask33a"),reply("old-answer33"),user("ask33b"),reply("ask33b-answered"),user("ask33c")];
        assert!(complete_history(&log[..3], "ask33b") && complete_history(&log, "ask33c"));
        for i in 0..5 {
            let mut partial = log.clone();
            partial.remove(i);
            assert!(!complete_history(&partial, "ask33c"));
        }
        log.swap(1, 3);
        assert!(!complete_history(&log, "ask33c"));
        log.swap(1, 3);
        log.drain(2..4);
        assert!(!complete_history(&log, "ask33c"));
    }

    #[test]
    fn print_requires_a_sent_400_and_application_failure() {
        use std::os::unix::process::ExitStatusExt;
        let mut log = [response("BAD57")];
        let status = std::process::ExitStatus::from_raw;
        assert!(rejected_print(&status(3 << 8), &log));
        assert!(!rejected_print(&status(9 << 8), &[]));
        for raw in [0, 124 << 8, 9, 15] { assert!(!rejected_print(&status(raw), &log)); }
        let [r] = &mut log;
        r.failure_status = None;
        assert!(!rejected_print(&status(3 << 8), &log));
    }

    #[test]
    fn only_another_machine_counts_as_outside() {
        let call = |address: &str| super::leaves_the_machine(&format!("12 connect(9, {{{address}}}, 16) = -1 ENETUNREACH"));
        assert!(call("sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr(\"192.0.2.1\")"));
        assert!(call("sa_family=AF_INET6, sin6_port=htons(443), inet_pton(AF_INET6, \"2001:db8::1\", &sin6_addr)"));
        assert!(!call("sa_family=AF_INET, sin_port=htons(80), sin_addr=inet_addr(\"127.0.0.1\")"));
        assert!(!call("sa_family=AF_INET6, sin6_port=htons(80), inet_pton(AF_INET6, \"::1\", &sin6_addr)"));
        assert!(!call("sa_family=AF_UNIX, sun_path=\"door.sock\""));
    }
}
