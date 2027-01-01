//! Command-boundary checks shared by both adapters.
use super::*;
use crate::prime::{input_visible, signal_owned, READY};
use nix::sys::signal::Signal;
use std::fs;

pub(super) fn io<T>(result: std::io::Result<T>) -> Result<T, String> {
    result.map_err(|e| e.to_string())
}

pub(super) fn quit(term: &mut Term) -> Result<(), String> {
    term.send(QUIT);
    if term.exit(5.0).is_some_and(|s| s.success()) { Ok(()) } else { Err("chat did not exit cleanly".into()) }
}

pub(super) fn exchange(trial: &Trial, term: &mut Term, prompt: &str, answer: &str) -> Result<Request, String> {
    let index = trial.provider.log().len();
    trial.provider.on(prompt, vec![say(answer)]);
    trial.submit(term, prompt, ENTER)?;
    term.see(10.0, answer)?;
    if !trial.provider.wait(1.0, |log| log.get(index).is_some_and(|r| r.ended.is_some())) {
        return Err(format!("{prompt}: provider did not finish"));
    }
    let log = trial.provider.log();
    let [request] = &log[index..] else { return Err(format!("{prompt}: expected one new request")); };
    if request.rule.as_deref() != Some(prompt) || !matches!(request.ended, Some((_, false))) {
        return Err(format!("{prompt}: unexpected or incomplete request"));
    }
    Ok(request.clone())
}

fn exact_user(request: &Request, prompt: &str) -> bool {
    let mut users = messages(request).iter().filter(|m| m["role"] == "user")
        .map(text_of).filter(|text| !text.starts_with("[harness-digest]\n"));
    users.next().as_deref() == Some(prompt) && users.next().is_none()
}

pub(super) fn row1() -> Seen {
    let trial = Trial::new("row1", json!({}));
    let product = &trial.product;
    io(fs::remove_dir_all(&product.agent))?;
    io(fs::create_dir(&product.agent))?;
    let run = |args: &[&str]| -> Result<String, String> {
        let output = product.run(args, None)?;
        let text = String::from_utf8(output.stdout).map_err(|e| e.to_string())?;
        if !output.status.success() || text.trim().is_empty() || !output.stderr.is_empty() {
            return Err(format!("{args:?}: {}, {} stdout bytes, {} stderr bytes", output.status, text.len(), output.stderr.len()));
        }
        Ok(text)
    };
    let version = run(&["--version"])?;
    let number = version.split_whitespace().last().unwrap_or("").split('-').next().unwrap_or("");
    let valid = number.split('.').count() == 3 && number.split('.').all(|n| n.parse::<u32>().is_ok());
    let help = run(&["--help"])?;
    let list = run(&["help", "list"])?;
    let aliases = run(&["-v"])? == version && run(&["-h"])? == help && run(&["help"])? == help
        && run(&["list", "--help"])? == list;
    let specific = help.contains("-p") && help.contains("--help") && list != help && list.contains("list") && list.contains("--json");
    let clean = io(fs::read_dir(&product.agent))?.next().is_none() && trial.provider.log().is_empty()
        && processes().iter().all(|p| p.role == Role::Other);
    Ok((valid && specific && aliases && clean, format!("Version {number:?}, aliases agree: {aliases}, specific help: {specific}, no state or workers: {clean}"),
        json!({"version":number,"aliases":aliases,"specific":specific,"clean":clean})))
}

pub(super) fn row2() -> Seen {
    let trial = Trial::new("row2", json!({}));
    let mut first = trial.product.cold_chat()?;
    let cold = first.wait(1.0, input_visible)?.duration_since(first.started);
    let empty = trial.product.session_files().is_empty();
    first.see(10.0, READY)?;
    if !until(5.0, || with_role(Role::Door).len() == 1) { return Err("no manager after opening chat".into()); }
    let door = trial.only(Role::Door)?;
    quit(&mut first)?;
    // The first chat can acquire its own journal after the prompt is displayed.
    let existing = trial.product.session_files();
    if !signal_owned(door, Signal::SIGSTOP) { return Err("manager did not survive the screen".into()); }
    let blocked = (|| -> Result<_, String> {
        let screen = trial.product.cold_chat()?;
        let shown = screen.wait(1.0, input_visible).map_err(|e| format!("manager stopped: {e}"))?.duration_since(screen.started);
        Ok((screen, shown, trial.product.session_files() == existing))
    })();
    if !signal_owned(door, Signal::SIGCONT) { return Err("could not resume manager".into()); }
    let (mut second, held, unsaved) = blocked?;
    second.see(10.0, READY)?;
    quit(&mut second)?;
    let ok = empty && unsaved && cold <= Duration::from_secs(1) && held <= Duration::from_secs(1)
        && trial.provider.log().is_empty() && trial.only(Role::Door)? == door;
    Ok((ok, format!("Prompt after {cold:?}, with manager stopped {held:?}, no new journal at either prompt: {empty}/{unsaved}"),
        json!({"cold_ms":cold.as_millis(),"held_ms":held.as_millis(),"empty":empty,"held_empty":unsaved})))
}

pub(super) fn row3() -> Seen {
    let trial = Trial::new("row3", json!({}));
    let text = "Grüße 世界 🌲";
    trial.provider.on(text, vec![say("early-answer3")]);
    let mut chat = trial.product.cold_chat()?;
    let early = !chat.text().contains(READY);
    chat.send(format!("{text}{}", crate::prime::EARLY_ENTER).as_bytes());
    chat.see(10.0, "early-answer3")?;
    let visible = chat.wait(1.0, |s| s.contains(text) && s.matches("early-answer3").count() == 1).is_ok();
    quit(&mut chat)?;
    let log = trial.provider.log();
    let exact = matches!(log.as_slice(), [one] if exact_user(one, text) && one.rule.as_deref() == Some(text));
    Ok((early && visible && exact, format!("Before ready: {early}, echoed once with answer: {visible}, exact Unicode request: {exact}"),
        json!({"early":early,"visible":visible,"exact":exact,"requests":log.len()})))
}

pub(super) fn draft(line: &str) -> Option<&str> {
    let line = line.trim();
    line.strip_prefix("ready> ").or_else(|| line.strip_prefix("> ")).map(str::trim_start)
}

fn completion(screen: &str, typed: &str, name: &str) -> bool {
    let item = |line: &str| {
        let selected = line.trim_start().strip_prefix("› ");
        let Some(entry) = selected.or_else(|| {
            // Only the initial menu needs an unselected second option.
            if typed != "/" { return None; }
            line.strip_prefix("      ").or_else(|| line.strip_prefix("  /"))
        }) else { return false; };
        let mut words = entry.split_whitespace();
        let first = words.next().unwrap_or_default().trim_start_matches('/');
        if first == name {
            if screen.lines().any(|l| l.starts_with("ready> ")) && !entry.contains("   ") { return false; }
            return !matches!(words.next(), Some("is" | "unavailable" | "unknown" | "not"));
        }
        typed == "/autonomous" && name == "autonomous" && entry.starts_with("au…  [status|off|on ")
            && screen.lines().any(|l| l.trim() == "Set or view autonomous mode with an optional budget")
    };
    screen.lines().any(|line| draft(line) == Some(typed)) &&
        screen.lines().any(|line| draft(line).is_none() && item(line))
}

pub(super) fn row8() -> Seen {
    let trial = Trial::new("row8", json!({}));
    let mut chat = trial.product.new_chat()?;
    let commands = "settings model effort fast tier export import share copy btw name session system-prompt logs traces telemetry context changelog update nightly hotkeys fork clone tree login logout mcp plugins new compact refine goal autonomous rlm-max-depth heartbeat heartbeats factory resume reload speed quit";
    chat.send(b"/");
    chat.wait(2.0, |s| completion(s, "/", "settings") && completion(s, "/", "model"))?;
    chat.send(b"\x15");
    let mut missing = vec![];
    for (word, canonical) in commands.split_whitespace().map(|w| (w, w)).chain([
        ("thinking", "effort"), ("side", "btw"), ("rename", "name"), ("usage", "context"), ("clear", "new")
    ]) {
        let typed = format!("/{word}");
        chat.send(typed.as_bytes());
        // Require a separate completion row, never just the typed draft.
        let found = chat.wait(0.5, |s| completion(s, &typed, canonical)).is_ok();
        if !cfg!(feature = "codedive") && !found && word == "fast" {
            // A provider can hide this shortcut from completion. Require actual local dispatch.
            chat.send(ENTER);
            chat.wait(2.0, |s| s.lines().any(|l| l.trim_start().starts_with("Fast mode requires GPT-")))
                .map_err(|e| format!("fast: {e}"))?;
        } else if !found { missing.push(word); }
        chat.send(b"\x15");
    }
    trial.submit(&mut chat, "/modle", ENTER)?;
    chat.wait(3.0, |s| s.lines().any(|line| {
        matches!(line.trim(), "Did you mean /model?" | "Unknown command: /modle. Did you mean /model?")
    })).map_err(|e| format!("typo suggestion absent, missing completions {missing:?}: {e}"))?;
    let local = trial.provider.log().is_empty();
    let text = "/zzzz hello";
    let request = exchange(&trial, &mut chat, text, "literal-answer8")?;
    let literal = exact_user(&request, text);
    Ok((missing.is_empty() && local && literal, format!("Missing completions: {missing:?}, typo stayed local: {local}, literal sent: {literal}"),
        json!({"missing":missing,"local":local,"literal":literal})))
}

fn completed_path(sent: &str, expected: &str) -> bool {
    // A completion at the end of the draft can insert one ASCII space for the next word.
    sent == expected || (expected.ends_with(".txt") && sent.strip_suffix(' ') == Some(expected))
}

pub(super) fn row9() -> Seen {
    let trial = Trial::new("row9", json!({}));
    let root = &trial.product.project;
    for dir in ["src", "ignored"] {
        io(fs::create_dir(root.join(dir)))?;
        io(fs::write(root.join(dir).join("needle9.txt"), "contents9"))?;
    }
    io(fs::write(root.join(".gitignore"), "ignored/\n"))?;
    let mut chat = trial.product.new_chat()?;
    for (prefix, suffix, answer) in [("", "", "first-file9"), ("open ", " later", "second-file9")] {
        chat.send(format!("{prefix}{suffix}").as_bytes());
        for _ in 0..suffix.len() { chat.send(b"\x1b[D"); }
        chat.send(b"@needle9");
        chat.wait(3.0, |s| {
            s.lines().any(|l| draft(l) == Some(format!("{prefix}@needle9{suffix}").as_str())) &&
                s.lines().any(|l| !l.contains('@') && l.contains("src/needle9.txt"))
        })?;
        pause(0.15);
        if chat.text().contains("ignored/") { return Err("ignored path in completion menu".into()); }
        chat.send(ENTER);
        let expected = crate::prime::inserted_path(prefix, "src/needle9.txt", suffix);
        chat.wait(2.0, |s| s.lines().any(|l| draft(l) == Some(&expected)))?;
        trial.provider.on("src/needle9.txt", vec![say(answer)]);
        chat.send(ENTER);
        chat.see(8.0, answer)?;
        let log = trial.provider.log();
        let user = log.last().and_then(|r| messages(r).last()).ok_or("missing completed input")?;
        let sent = text_of(user);
        if user["role"] != "user" || !completed_path(&sent, &expected) {
            return Err(format!("unexpected completed input: {:?}", short(&sent)));
        }
    }
    let count = trial.provider.log().len();
    Ok((count == 2, format!("Start and mid-line completion, {count} requests"), json!({"requests":count})))
}

pub(super) fn row10() -> Seen {
    let trial = Trial::new("row10", json!({}));
    let mut chat = trial.product.new_chat()?;
    let shell = |chat: &mut Term, line: &str| -> Result<(), String> {
        chat.send(line.as_bytes());
        chat.wait(2.0, |s| s.lines().any(|l| l.trim_end().ends_with(line.trim_start_matches('!')) && l.contains('!')))?;
        chat.send(ENTER);
        Ok(())
    };
    let mut included = true;
    for (line, file, output) in [("!cat one", "one", "shared10"), ("!!cat two", "two", "private10")] {
        io(fs::write(trial.product.project.join(file), output))?;
        shell(&mut chat, line)?;
        chat.see(5.0, output)?;
        if file == "one" {
            if !trial.provider.log().is_empty() { return Err("! sent a model request".into()); }
            let first = exchange(&trial, &mut chat, "inspect10", "shared-answer10")?;
            included = first.body["messages"].to_string().contains("shared10");
        }
    }
    let local = trial.provider.log().len() == 1;
    let request = exchange(&trial, &mut chat, "read10", "context-answer10")?;
    let history = request.body["messages"].to_string();
    included &= !history.contains("private10") && !history.contains("cat two");
    shell(&mut chat, "!echo $$ > running10; exec sleep 300")?;
    let pid = trial.product.project.join("running10");
    if !until(4.0, || pid.exists()) { return Err("no running shell process".into()); }
    let child = io(fs::read_to_string(pid))?.trim().parse::<i32>().map_err(|e| e.to_string())?;
    if !alive(child) { return Err("shell exited before Escape".into()); }
    trial.product.stop_turn(&mut chat);
    let cancelled = until(6.0, || !alive(child));
    quit(&mut chat)?;
    trial.product.shutdown()?;
    let file = one_file(&trial)?;
    let resumed = trial.product.resume(file.to_str().ok_or("invalid journal path")?)?;
    let saved = resumed.wait(8.0, |s| s.contains("shared10") && s.contains("private10") && s.contains("context-answer10")).is_ok();
    Ok((local && included && cancelled && saved && trial.provider.log().len() == 2,
        format!("Local: {local}, inclusion/exclusion: {included}, cancelled: {cancelled}, restored: {saved}"),
        json!({"local":local,"context":included,"shared_output":history.contains("shared10"),"excluded_output":history.contains("private10"),"excluded_command":history.contains("cat two"),"cancelled":cancelled,"restored":saved,"screen":compact(&resumed.text())})))
}

pub(super) fn row11() -> Seen {
    let trial = Trial::new("row11", json!({}));
    let mut chat = trial.product.new_chat()?;
    exchange(&trial, &mut chat, "prior11", "prior-answer11")?;
    trial.provider.on("ask11", vec![say("first-11 half-11 "), Part::Hold("hold11"), say("second-11 end-11")]);
    trial.submit(&mut chat, "ask11", ENTER)?;
    chat.see(8.0, "first-11 half-11")?;
    trial.provider.on("side11", vec![say("aside-answer11")]);
    trial.provider.on("more11", vec![say("aside-followup11")]);
    trial.submit(&mut chat, "/btw side11", ENTER)?;
    chat.see(5.0, "aside-answer11")?;
    trial.submit(&mut chat, crate::prime::SIDE_FOLLOW_UP, ENTER)?;
    chat.see(5.0, "aside-followup11")?;
    let log = trial.provider.log();
    let [_, main, side, more] = log.as_slice() else { return Err("expected a prior exchange, one held turn and two side requests".into()); };
    let held = main.ended.is_none() && main.rule.as_deref() == Some("ask11");
    if [side, more].iter().any(|r| r.body.get("tools").is_some_and(|v| !v.is_array())) {
        return Err("malformed side tool list".into());
    }
    let schemas = [side, more].map(|r| r.body["tools"].as_array().map_or(0, Vec::len));
    let blocked = if schemas == [0, 0] {
        true
    } else if crate::prime::ALLOWS_SIDE_SCHEMA && schemas == [1, 1]
        && [side, more].iter().all(|r| r.body["tools"][0]["function"]["name"] == "python_repl") {
        // Prime advertises a tool even when side-thread execution is disabled.
        // Challenge it with a real call and require an explicit rejection.
        trial.provider.on("probe11", vec![cell("open('side-effect11','w').close()")]);
        trial.provider.on("", vec![say("side-refused11")]);
        trial.submit(&mut chat, "probe11", ENTER)?;
        chat.see(6.0, "side-refused11")?;
        let attempts = trial.provider.log();
        matches!(&attempts[4..], [call, reply] if call.rule.as_deref() == Some("probe11")
            && messages(reply).last().is_some_and(|m| m["role"] == "tool" && m["tool_call_id"] == "call-4-0"
                && text_of(m).starts_with("Tools are deactivated in this side thread.")))
            && !trial.product.project.join("side-effect11").exists()
    } else { false };
    let separate = side.rule.as_deref() == Some("side11") && more.rule.as_deref() == Some("more11")
        && blocked
        && side.body["messages"].to_string().contains("prior-answer11")
        && more.body["messages"].to_string().contains("side11")
        && more.body["messages"].to_string().contains("aside-answer11");
    chat.send(crate::prime::STOP);
    trial.provider.release("hold11");
    chat.see(8.0, "first-11 half-11 second-11 end-11")?;
    let next = exchange(&trial, &mut chat, "normal11", "main-answer11")?;
    quit(&mut chat)?;
    trial.product.shutdown()?;
    let file = one_file(&trial)?;
    let journal = io(fs::read_to_string(file))?;
    let main = next.body["messages"].to_string();
    let clean = journal.contains("main-answer11") && ["side11", "more11", "aside-answer11", "aside-followup11", "probe11", "side-refused11"].iter()
        .all(|word| !journal.contains(word) && !main.contains(word));
    Ok((held && separate && clean, format!("Held: {held}, isolated side exchange: {separate}, main history clean: {clean}"),
        json!({"held":held,"separate":separate,"clean":clean,"copied_main":side.body["messages"].to_string().contains("prior-answer11"),
            "copied_side":more.body["messages"].to_string().contains("aside-answer11"),
            "tool_counts":schemas,"tools_blocked":blocked})))
}

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

fn image_case(vision: bool, fallback: bool) -> Result<Value, String> {
    let settings = if fallback { json!({"imageModel":"parity/fake-2"}) } else { json!({}) };
    let trial = Trial::new("row12", settings);
    let path = trial.product.agent.join("models.json");
    let mut config: Value = serde_json::from_slice(&io(fs::read(&path))?).map_err(|e| e.to_string())?;
    let models = &mut config["providers"]["parity"]["models"];
    models[0]["input"] = if vision { json!(["text", "image"]) } else { json!(["text"]) };
    models[1]["input"] = json!(["text", "image"]);
    io(fs::write(path, config.to_string()))?;
    let mut bytes = openssl::base64::decode_block(PNG).map_err(|e| e.to_string())?;
    bytes.truncate(PNG.len() * 3 / 4 - PNG.chars().filter(|&c| c == '=').count());
    io(fs::write(trial.product.project.join("shot.png"), &bytes))?;
    trial.provider.on("inspect12", vec![say("seen12")]);
    let output = trial.product.print("inspect12", &["@shot.png"], None)?;
    let log = trial.provider.log();
    let err = String::from_utf8_lossy(&output.stderr);
    let urls: Vec<_> = log.iter().flat_map(messages).filter(|m| m["role"] == "user")
        .flat_map(|m| m["content"].as_array().into_iter().flatten())
        .filter(|part| part["type"] == "image_url").map(|part| &part["image_url"]["url"]).collect();
    let matched = urls.len() == 1 && *urls[0] == format!("data:image/png;base64,{PNG}");
    let model = log.first().map(|r| &r.body["model"]);
    let good = if !vision && !fallback {
        log.is_empty() && output.status.code().is_some_and(|code| code != 0 && code != 124)
            && err.contains("imageModel") && err.contains("/model")
    } else {
        output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "seen12"
            && log.len() == 1 && matched && model == Some(&json!(if fallback { "fake-2" } else { "fake-1" }))
    };
    Ok(json!({"pass":good,"requests":log.len(),"model":model,"same_png":matched,"exit":output.status.code(),"error":short(&err)}))
}

pub(super) fn row12() -> Seen {
    let cases = json!({"vision":image_case(true, false)?, "text_only":image_case(false, false)?, "fallback":image_case(false, true)?});
    let good = cases.as_object().unwrap().values().all(|case| case["pass"] == true);
    Ok((good, format!("Vision: {}, refusal: {}, fallback: {}", cases["vision"]["pass"], cases["text_only"]["pass"], cases["fallback"]["pass"]), cases))
}

pub(super) fn row24() -> Seen {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let trial = Trial::new("row24", json!({}));
    let root = &trial.product.project;
    let first = root.join("first.txt");
    let second = root.join("second.txt");
    io(fs::write(&first, "left\r\n"))?;
    io(fs::write(&second, "right\n"))?;
    io(fs::set_permissions(&first, fs::Permissions::from_mode(0o755)))?;
    io(symlink("first.txt", root.join("link.txt")))?;
    let mut chat = trial.product.new_chat()?;
    let update = |file: &str, from: &str| format!("*** Update File: {file}\n@@\n-{from}\n+changed\n");
    let left = update("first.txt", "left");
    let mut refused = vec![];
    for (i, part) in [
        format!("{left}{}", update("second.txt", "not there")),
        update("link.txt", "left"), update("../project/first.txt", "left"),
        format!("{left}{left}"), format!("{left}{}", update("second.txt", "right"))
    ].into_iter().enumerate() {
        let patch = format!("*** Begin Patch\n{part}*** End Patch");
        let code = format!("try:\n    await apply_patch({})\n    print('accepted24')\nexcept Exception as e:\n    print('rejected24', type(e).__name__, e)", json!(patch));
        let result = trial.cell(&mut chat, &format!("patch24-{i}"), &code)?;
        let (a, b) = (io(fs::read(&first))?, io(fs::read(&second))?);
        let intact = io(fs::symlink_metadata(root.join("link.txt")))?.is_symlink()
            && io(fs::metadata(&first))?.permissions().mode() & 0o777 == 0o755;
        if i < 4 {
            if !intact || a != b"left\r\n" || b != b"right\n" || !result.starts_with("rejected24 ") {
                return Err(format!("invalid patch {i}: files or permissions changed, or no refusal: {}", short(&result)));
            }
            refused.push(result);
        } else {
            let good = intact && a == b"changed\r\n" && b == b"changed\n" && result.trim() == "accepted24";
            return Ok((good, format!("Four refusals, final patch: {:?}, files/mode/line endings correct: {good}", short(&result)),
                json!({"refused":refused,"applied":good})));
        }
    }
    Err("valid patch missing".into())
}

pub(super) fn one_file(trial: &Trial) -> Result<std::path::PathBuf, String> {
    let files = trial.product.session_files();
    let [file] = files.as_slice() else { return Err(format!("expected one journal, found {}", files.len())); };
    Ok(file.clone())
}

pub(super) fn journal(bytes: &[u8]) -> Result<Vec<Value>, String> {
    if !bytes.ends_with(b"\n") { return Err("unterminated journal".into()); }
    bytes[..bytes.len()-1].split(|&b| b == b'\n')
        .map(|line| serde_json::from_slice(line).map_err(|e| format!("invalid journal entry: {e}"))).collect()
}

pub(super) fn count(rows: &[Value], role: &str, text: &str) -> usize {
    rows.iter().filter(|row| row["type"] == "message" && row["message"]["role"] == role
        && text_of(&row["message"]) == text).count()
}

fn reopen(index: usize, tail: &[u8]) -> Result<Value, String> {
    let trial = Trial::new("journal", json!({}));
    let file = io(crate::measure::fixture(&trial.product, index, 2, tail.is_empty()))?;
    let prefix = io(fs::read(&file))?;
    io(fs::write(&file, [prefix.as_slice(), tail].concat()))?;
    let mut chat = trial.product.resume(file.to_str().ok_or("invalid path")?)?;
    let old = [format!("question 0 of session {index}"), format!("answer 0 of session {index}"),
        format!("question 1 of session {index}"), crate::measure::tail_of(index)];
    chat.wait(6.0, |screen| old.iter().all(|s| screen.matches(s).count() == 1))?;
    let request = exchange(&trial, &mut chat, "append-journal", "appended-answer")?;
    let history: Vec<_> = messages(&request).iter().filter(|m| matches!(m["role"].as_str(), Some("assistant" | "user")))
        .map(text_of).filter(|t| !t.starts_with("[harness-digest]\n")).collect();
    let complete = history == [old.as_slice(), &["append-journal".into()]].concat();
    quit(&mut chat)?;
    trial.product.shutdown()?;
    let bytes = io(fs::read(&file))?;
    let rows = journal(&bytes)?;
    let exact = bytes.starts_with(&prefix) && one_file(&trial)? == file;
    let appended = count(&rows, "user", "append-journal") == 1 && count(&rows, "assistant", "appended-answer") == 1;
    Ok(json!({"pass":complete && exact && appended && trial.provider.log().len() == 1,
        "history":complete,"prefix":exact,"appended":appended,"records":rows.len()}))
}

pub(super) fn row36() -> Seen {
    let report = reopen(36, b"")?;
    Ok((report["pass"] == true, format!("Version 3 with unknown record: {report}"), report))
}

pub(super) fn row37() -> Seen {
    let check = |index, tail: &[u8]| reopen(index, tail).unwrap_or_else(|e| json!({"error":e}));
    let a = check(37, b"{\"type\":\"message\",\"id\":\"partial");
    let b = check(137, &[0; 64]);
    Ok((a["pass"] == true && b["pass"] == true, format!("Cut row: {}, zero tail: {}", a["pass"], b["pass"]),
        json!({"cut":a,"zeros":b})))
}

pub(super) fn row38() -> Seen {
    let trial = Trial::new("row38", json!({}));
    let trace = trial.product.root.join("sync.trace");
    let mut chat = trial.product.traced_chat(&trace)?;
    chat.see(10.0, READY)?;
    trial.provider.on("persist38", vec![Part::Hold("before38"), say("done38")]);
    trial.submit(&mut chat, "persist38", ENTER)?;
    trial.provider.wait_for("persist38", 5.0).ok_or("no held request")?;
    let before = io(fs::read_to_string(&trace))?;
    trial.provider.release("before38");
    chat.wait(10.0, |s| s.contains("done38") && (s.contains("\tidle") || s.contains("110 (0%)")))?;
    let trace_text = io(fs::read_to_string(&trace))?;
    let syncs = trace_text.strip_prefix(&before).ok_or("trace truncated during answer")?;
    let file = one_file(&trial)?;
    let synced = syncs.lines().any(|line| (line.contains("fsync(") || line.contains("fdatasync("))
        && line.contains(file.to_string_lossy().as_ref()) && line.trim_end().ends_with("= 0"));
    let worker = trial.only(Role::Session)?;
    let door = trial.only(Role::Door)?;
    kill(worker);
    kill(door);
    for ui in with_role(Role::Ui) { kill(ui.pid); }
    drop(chat);
    if !until(3.0, || !alive(worker) && !alive(door)) { return Err("original processes survived".into()); }
    let rows = journal(&io(fs::read(&file))?)?;
    let saved = count(&rows, "assistant", "done38") == 1 && count(&rows, "user", "persist38") == 1;
    let resumed = trial.product.resume(file.to_str().ok_or("invalid path")?)?;
    let visible = resumed.wait(8.0, |s| s.matches("done38").count() == 1 && s.matches("persist38").count() == 1).is_ok();
    let requests = trial.provider.log().len();
    Ok((synced && saved && visible && requests == 1, format!("Journal sync: {synced}, saved once: {saved}, restored: {visible}, requests: {requests}"),
        json!({"synced":synced,"saved":saved,"visible":visible,"requests":requests,"screen":compact(&resumed.text())})))
}

pub(super) fn row39() -> Seen {
    let trial = Trial::new("row39", json!({}));
    let first = half_answer(&trial, "39", "hold39")?;
    let id = trial.session()?;
    let worker = trial.only(Role::Session)?;
    let mut second = trial.product.resume(&id)?;
    second.see(8.0, "ask39")?;
    second.wait(8.0, crate::prime::joined_busy)?;
    let partial = second.text().contains("first-39 half-39");
    // Joining the existing writer is observable before the held answer ends.
    // Row 44 separately checks partial replay on attach.
    let shared = trial.only(Role::Session)? == worker && trial.session()? == id
        && matches!(trial.provider.log().as_slice(), [r] if r.rule.as_deref() == Some("ask39") && r.ended.is_none());
    trial.provider.release("hold39");
    let answer = "first-39 half-39 second-39 end-39";
    for term in [&first, &second] { term.see(8.0, answer)?; }
    let request = exchange(&trial, &mut second, "second39", "from-peer39")?;
    first.wait(5.0, |s| s.matches("from-peer39").count() == 1 && s.matches(answer).count() == 1)?;
    let one = trial.only(Role::Session)? == worker && trial.session()? == id && trial.provider.log().len() == 2;
    let history = messages(&request).iter().filter(|m| m["role"] == "assistant" && text_of(m) == answer).count() == 1;
    let rows = journal(&io(fs::read(one_file(&trial)?))?)?;
    let saved = [("user","ask39"),("assistant",answer),("user","second39"),("assistant","from-peer39")]
        .iter().all(|(role,text)| count(&rows, role, text) == 1);
    Ok((shared && one && history && saved, format!("Shared while busy: {shared}, one worker: {one}, history: {history}, saved once: {saved}"),
        json!({"shared":shared,"partial_before_release":partial,"one":one,"history":history,"saved":saved})))
}

pub(super) fn row48() -> Seen {
    let trial = Trial::new("row48", json!({}));
    let mut chat = Term::spawn(trial.product.command(&["--no-session"]))?;
    chat.see(10.0, READY)?;
    let request = exchange(&trial, &mut chat, "temporary48", "unsaved-answer48")?;
    let worker = trial.only(Role::Session)?;
    let empty = trial.product.session_files().is_empty();
    quit(&mut chat)?;
    let released = until(40.0, || !alive(worker) && with_role(Role::Session).is_empty());
    let clean = empty && trial.product.session_files().is_empty();
    Ok((released && clean && exact_user(&request, "temporary48") && trial.provider.log().len() == 1,
        format!("No journal: {clean}, worker released: {released}"), json!({"no_journal":clean,"released":released})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_both_the_menu_option_and_the_typed_draft() {
        let shown = |s| completion(s, "/model", "model");
        assert!(shown("› /model   Choose a model\nready> /model"));
        assert!(shown("› model\n >  /model"));
        for wrong in ["ready> /model", "> /model", "› /model", "› /models\n> /model",
                      "› /model   Help\nready> /other", "› /model\nready> /model extra"] {
            assert!(!shown(wrong));
        }
    }

    #[test]
    fn error_echoes_do_not_count_as_menu_entries() {
        for (typed, name) in [("/", "settings"), ("/", "model"), ("/model", "model"), ("/thinking", "effort")] {
            for prefix in ["", "› ", "  "] {
                assert!(!completion(&format!("{prefix}{typed} is unavailable\nready> {typed}"), typed, name));
            }
        }
        let one = "› /settings   Preferences\nready> /";
        assert!(completion(one, "/", "settings"));
        assert!(!completion(one, "/", "model"));
        assert!(!completion("› /thinking\nready> /thinking", "/thinking", "effort"));
        assert!(!completion("› /model\nready> /model", "/model", "model"));
    }

    #[test]
    fn exact_file_insertion_preserves_the_rest_of_the_draft() {
        let at_end = "@src/needle9.txt";
        assert!(completed_path("@src/needle9.txt ", at_end));
        assert!(!completed_path("@src/needle9.txt extra", at_end));
        let middle = "open @src/needle9.txt later";
        assert!(completed_path(middle, middle));
        assert!(!completed_path("open @src/needle9.txt wrong later", middle));
        assert!(!completed_path("open @src/needle9.txt", middle));
        let visible = crate::prime::inserted_path("open ", "src/needle9.txt", " later");
        assert!(completed_path(&visible, &visible));
        assert!(!completed_path("open @src/needle9.txt   later", &visible));
    }
}
