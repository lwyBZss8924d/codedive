//! Shared command-boundary scenarios. Evidence comes from the product, never a fixture alone.
use super::*;
#[path = "formats.rs"]
mod formats;
use crate::measure::{fixture, tail_of};
use crate::prime::{capture, PICKER, PICKER_READY, STOP};
use std::fs;
use std::path::Path;
use std::process::Output;

fn verdict(ok: bool, evidence: Value) -> Seen {
    Ok((ok, short(&evidence.to_string()), evidence))
}

fn require(ok: bool, reason: &str) -> Result<(), String> {
    ok.then_some(()).ok_or_else(|| reason.to_owned())
}

fn read_json(path: &Path) -> Result<Value, String> {
    serde_json::from_slice(&io(fs::read(path))?).map_err(|e| e.to_string())
}

fn config(p: &Product, name: &str, edit: impl FnOnce(&mut Value)) -> Result<(), String> {
    let path = p.agent.join(name);
    let mut value = read_json(&path)?;
    edit(&mut value);
    io(fs::write(path, value.to_string()))
}

fn output(out: Output, label: &str) -> Result<String, String> {
    if !out.status.success() {
        return Err(format!("{label}: exit {:?}: {}", out.status.code(), short(&String::from_utf8_lossy(&out.stderr))));
    }
    String::from_utf8(out.stdout).map_err(|e| e.to_string())
}

fn run(p: &Product, args: &[&str]) -> Result<String, String> {
    output(p.run(args, None)?, args[0])
}

fn path_str(path: &Path) -> Result<&str, String> {
    path.to_str().ok_or("invalid path".into())
}

fn local(trial: &Trial, chat: &mut Term, text: &str) -> Result<(), String> {
    trial.submit(chat, text, ENTER)?;
    // Some commands complete their argument on the first Enter.
    pause(0.18);
    if chat.text().lines().any(|l| draft(l) == Some(text)) {
        chat.send(ENTER);
    }
    Ok(())
}

pub(super) fn row7() -> Seen {
    let t = Trial::new("choice", json!({"defaultProvider":"openrouter"}));
    // The completions client only sends service_tier for a tier-capable provider.
    config(&t.product, "models.json", |m| {
        let mut provider = m["providers"]["parity"].take();
        provider["models"][1]["reasoning"] = json!(true);
        provider["models"][1]["id"] = json!("openai/gpt-5.4");
        provider["models"][1]["name"] = json!("openai/gpt-5.4");
        m["providers"] = json!({"openrouter": provider});
    })?;
    let mut chat = t.product.new_chat()?;
    local(&t, &mut chat, "/model")?;
    chat.see(3.0, "Search models")?;
    chat.send(b"openai/gpt-5.4");
    chat.see(3.0, "openai/gpt-5.4")?;
    pause(0.25);
    chat.send(ENTER);
    pause(0.25);
    for cmd in ["/effort high", "/tier flex"] {
        local(&t, &mut chat, cmd)?;
        if cmd == "/tier flex" {
            pause(0.15);
            if chat.text().lines().any(|l| draft(l).is_some_and(|s| s.starts_with("/tier"))) {
                chat.send(ENTER);
            }
        }
    }
    let first = exchange(&t, &mut chat, "choice7", "picked7")?;
    quit(&mut chat)?;
    t.product.shutdown()?;
    let mut resumed = t.product.resume(path_str(&one_file(&t)?)?)?;
    resumed.see(8.0, "picked7")?;
    let next = exchange(&t, &mut resumed, "confirm7", "restored7")?;
    let settings = read_json(&t.product.agent.join("settings.json"))?;
    let saved = settings["defaultModel"] == "openai/gpt-5.4"
        && settings["defaultThinkingLevel"] == "high"
        && settings["defaultServiceTier"] == "flex";
    let choices = [first, next].map(|r| {
        let effort = r.body.get("reasoning_effort").unwrap_or(&r.body["reasoning"]["effort"]);
        json!([r.body["model"], effort, r.body["service_tier"]])
    });
    verdict(
        saved && t.provider.log().len() == 2 && choices.iter().all(|v| *v == json!(["openai/gpt-5.4", "high", "flex"])),
        json!({"saved":saved,"requests":choices}),
    )
}

pub(super) fn row13() -> Seen {
    let t = Trial::new("settings", json!({"emojiShortcodes":false,"unknown13":{"preserve":13}}));
    let dir = t.product.project.join(crate::prime::PROJECT_CONFIG);
    io(fs::create_dir_all(&dir))?;
    io(fs::write(dir.join("settings.json"), r#"{"emojiShortcodes":true}"#))?;
    let mut chat = t.product.new_chat()?;
    exchange(&t, &mut chat, "test13", "answer13")?;
    let file = t.product.agent.join("settings.json");
    let before = read_json(&file)?;
    local(&t, &mut chat, "/settings")?;
    chat.see(4.0, "Quiet startup")?;
    chat.send(b"4");
    pause(0.2);
    let project = chat.text().lines().any(|l| l.contains("Emoji shortcodes") && l.trim_end().ends_with("true"))
        && before["emojiShortcodes"] == false;
    chat.send(b"1");
    pause(0.2);
    chat.send(b"quiet");
    chat.see(2.0, "Quiet startup")?;
    chat.send(ENTER);
    pause(0.3);
    chat.send(STOP);
    pause(0.25);
    if chat.text().contains("Type to search") {
        chat.send(STOP);
    }
    chat.wait(2.0, |s| !s.contains("Type to search"))?;
    let after = read_json(&file)?;
    let mut expected = before;
    expected["quietStartup"] = json!(true);
    let changed = expected == after;
    io(fs::write(t.product.agent.join("keybindings.json"), r#"{"app.exit":["ctrl+e"]}"#))?;
    local(&t, &mut chat, "/reload")?;
    chat.see(3.0, "keybindings")?;
    chat.send(QUIT);
    let old_disabled = chat.exit(0.5).is_none();
    chat.send(b"\x05");
    let rebound = old_disabled && chat.exit(3.0).is_some_and(|s| s.success());
    t.product.shutdown()?;
    io(fs::remove_file(dir.join("settings.json")))?;
    let mut again = t.product.new_chat()?;
    local(&t, &mut again, "/settings")?;
    again.wait(4.0, |s| s.lines().any(|l| l.contains("Quiet startup") && l.trim_end().ends_with("true")))?;
    again.send(b"4");
    let inherited = again
        .wait(2.0, |s| s.lines().any(|l| l.contains("Emoji shortcodes") && l.trim_end().ends_with("false")))
        .is_ok();
    verdict(
        project && inherited && changed && rebound && t.provider.log().len() == 1,
        json!({"project_override":project,"user_restored":inherited,"isolated_write":changed,"rebound":rebound}),
    )
}

fn marker_leak(dir: &Path) -> Result<bool, String> {
    for entry in io(fs::read_dir(dir))? {
        let entry = io(entry)?;
        let kind = io(entry.file_type())?;
        if kind.is_dir() && marker_leak(&entry.path())? {
            return Ok(true);
        }
        if kind.is_file()
            && entry.file_name() != "auth.json"
            && io(fs::read(entry.path()))?.windows(13).any(|w| w == b"kit-marker-14")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn row14() -> Seen {
    let t = Trial::new("key", json!({}));
    config(&t.product, "models.json", |m| m["providers"]["parity"]["apiKey"] = json!("KIT_MARKER"))?;
    t.provider.on("ask14", vec![say("accepted14")]);
    let mut cmd = t.product.command(&["-p", "ask14"]);
    cmd.env("KIT_MARKER", "kit-marker-14");
    let out = io(capture(cmd, b"", Duration::from_secs(20)))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let clean = !stdout.contains("kit-marker-14")
        && !String::from_utf8_lossy(&out.stderr).contains("kit-marker-14")
        && !marker_leak(&t.product.root)?;
    let log = t.provider.log();
    let sent = matches!(log.as_slice(), [r] if r.marker_header && r.route == "/v1/chat/completions"
        && !r.body.to_string().contains("kit-marker-14") && r.rule.as_deref() == Some("ask14"));
    verdict(
        out.status.success() && stdout.trim() == "accepted14" && clean && sent,
        json!({"header_only":sent,"private":clean,"answered":stdout.trim()=="accepted14","requests":log.len()}),
    )
}

pub(super) fn row32() -> Seen {
    let t = Trial::new("siblings", json!({}));
    let mut chat = t.product.new_chat()?;
    let parent = t.only(Role::Session)?;
    t.provider.on("child32", vec![Part::Hold("hold32"), say("unexpected32")]);
    let start =
        t.cell(&mut chat, "start32", "a = await rlm.spawn('child'+'32', name='first32')\nprint('started', a.name)")?;
    require(start.contains("started first32"), &format!("spawn: {}", short(&start)))?;
    let child = t.provider.wait_for("child32", 15.0).ok_or("child did not start")?;
    let workers = with_role(Role::Session);
    let pid = workers.iter().find(|p| p.pid != parent).ok_or("missing child worker")?.pid;
    let manage = t.cell(
        &mut chat,
        "manage32",
        r#"await rlm.rename('third32', session_id=a)
print('LIST', [s.session_name for s in await rlm.list_subagents()])
try:
    await rlm.spawn('duplicate32', name='third32')
except Exception as exc:
    print('REFUSED', str(exc))
await rlm.delete_subagent(a)
print('AFTER', [s.session_name for s in await rlm.list_subagents()])"#,
    )?;
    let gone = until(4.0, || !alive(pid)) && t.only(Role::Session).ok() == Some(parent);
    let listed = manage.contains("LIST ['third32']") && manage.contains("AFTER []");
    let refused = manage.contains("REFUSED")
        && manage.contains("third32")
        && (manage.contains("unavailable") || manage.contains("already exists"));
    let stopped =
        child.ended.is_none() && t.provider.with("child32").iter().any(|r| matches!(r.ended, Some((_, true))));
    t.provider.release("hold32");
    verdict(
        listed
            && refused
            && gone
            && stopped
            && workers.len() == 2
            && !t.provider.log().iter().any(|r| r.tail.contains("duplicate32")),
        json!({"renamed_deleted":listed,"duplicate_refused":refused,"gone":gone,"stopped":stopped,"reply":short(&manage)}),
    )
}

pub(super) fn row34() -> Seen {
    let t = Trial::new("picker", json!({}));
    for i in 0..100 {
        io(fixture(&t.product, i, 2, false))?;
    }
    let mut chat = half_answer(&t, "34", "hold34")?;
    let worker = t.only(Role::Session)?;
    chat.send(PICKER);
    chat.see(5.0, PICKER_READY)?;
    let mut seen = std::collections::BTreeSet::new();
    for _ in 0..105 {
        let before = chat.text();
        for i in 0..100 {
            let hits = before.matches(&format!("k{i:03}x")).count();
            require(hits <= 1, "duplicate session in picker")?;
            if hits == 1 {
                seen.insert(i);
            }
        }
        if seen.len() == 100 {
            break;
        }
        chat.send(b"\x1b[B");
        if chat.wait(0.25, |s| s != before).is_err() {
            pause(0.02);
        }
    }
    chat.send(b"k052x");
    chat.wait(3.0, |s| (0..100).all(|i| s.contains(&format!("saved k{i:03}x")) == (i == 52)))?;
    chat.send(ENTER);
    let tail = tail_of(52);
    chat.see(6.0, &tail)?;
    let screen = chat.text();
    let right = (0..100).all(|i| screen.contains(&tail_of(i)) == (i == 52));
    let held = matches!(t.provider.log().as_slice(), [r] if r.ended.is_none()) && alive(worker);
    chat.wait(3.0, |s| !s.contains(PICKER_READY) && s.contains(&tail))?;
    let next = exchange(&t, &mut chat, "switched34", "answer34")?;
    t.provider.release("hold34");
    let switched = messages(&next).iter().any(|m| m["role"] == "assistant" && text_of(m) == tail)
        && !messages(&next).iter().any(|m| text_of(m) == "ask34") && t.provider.log().len() == 2;
    verdict(seen.len() == 100 && right && held && switched,
        json!({"browsed":seen.len(),"correct_chat":right,"live_held":held,"switched":switched}))
}

fn rss(pid: u32) -> Result<u64, String> {
    io(fs::read_to_string(format!("/proc/{pid}/status")))?
        .lines()
        .find_map(|l| l.strip_prefix("VmRSS:")?.split_whitespace().next()?.parse().ok())
        .ok_or("missing client RSS".into())
}

fn numbers35(screen: &str) -> Vec<usize> {
    screen
        .lines()
        .filter_map(|line| {
            if line.contains(&tail_of(35)) {
                return Some(4999);
            }
            let prefix = line.split_once(" of session 35")?.0;
            for (key, bit) in [("question ", 0), ("answer ", 1)] {
                if let Some((_, n)) = prefix.rsplit_once(key) {
                    return n.parse::<usize>().ok().filter(|n| *n < 2500).map(|n| n * 2 + bit);
                }
            }
            None
        })
        .collect()
}

pub(super) fn row35() -> Seen {
    let t = Trial::new("scroll", json!({}));
    let file = io(fixture(&t.product, 35, 2500, false))?;
    let mut chat = t.product.resume(path_str(&file)?)?;
    chat.see(12.0, &tail_of(35))?;
    let mut samples = vec![rss(chat.child.id())?];
    let mut lowest = 5000;
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let visible = numbers35(&chat.text());
        let first = *visible.first().ok_or("no numbered rows on page")?;
        if !visible.windows(2).all(|w| w[1] == w[0] + 1) || visible.last().unwrap() + 1 < lowest {
            return Err(format!("gap or repeat before {lowest}: {visible:?}"));
        }
        lowest = first;
        if lowest <= 2500 && samples.len() == 1 {
            samples.push(rss(chat.child.id())?);
        }
        if lowest == 0 {
            break;
        }
        require(Instant::now() < deadline, "page traversal timed out")?;
        chat.send(crate::prime::PAGE_UP);
        chat.wait(1.5, |s| numbers35(s).first().is_some_and(|n| *n < lowest))
            .map_err(|_| format!("Page Up stuck at message {lowest}"))?;
    }
    samples.push(rss(chat.child.id())?);
    let spread = samples.iter().max().unwrap() - samples.iter().min().unwrap();
    verdict(
        spread < 10240 && t.provider.log().is_empty(),
        json!({"messages":5000,"rss_kib":samples,"spread_kib":spread}),
    )
}

pub(super) fn row40() -> Seen {
    let t = Trial::new("branch", json!({}));
    let file = io(fixture(&t.product, 40, 3, false))?;
    let mut chat = t.product.resume(path_str(&file)?)?;
    chat.see(8.0, &tail_of(40))?;
    let original = io(fs::read(&file))?;
    local(&t, &mut chat, "/fork")?;
    chat.wait(3.0, |s| {
        s.contains("question 1 of session 40") && s.lines().any(|l| l.trim().starts_with('›') && l.contains("question"))
    })?;
    let selected = |s: &str| s.lines().any(|l| l.trim().starts_with('›') && l.contains("question 1 of session 40"));
    for _ in 0..3 {
        if selected(&chat.text()) {
            break;
        }
        chat.send(b"\x1b[B");
        pause(0.15);
    }
    chat.wait(1.0, selected)?;
    chat.send(ENTER);
    chat.wait(5.0, |s| s.lines().any(|l| draft(l) == Some("question 1 of session 40")))?;
    chat.send(b"\x15");
    let req = exchange(&t, &mut chat, "branch40", "forked40")?;
    let history = messages(&req).iter().map(text_of).collect::<Vec<_>>();
    let isolated = history.iter().any(|s| s == "answer 0 of session 40")
        && !history.iter().any(|s| {
            s.contains("question 1 of session 40") || s.contains("question 2 of session 40") || s.contains(&tail_of(40))
        });
    let files = t.product.session_files();
    let new = files.iter().find(|f| **f != file).ok_or("fork did not create a new file")?;
    let saved = journal(&io(fs::read(new))?)?;
    let parent = saved.first().is_some_and(|r| r["parentSession"] == path_str(&file).unwrap_or_default());
    let intact = io(fs::read(file))? == original;
    verdict(
        files.len() == 2 && isolated && intact && parent && count(&saved, "assistant", "forked40") == 1,
        json!({"isolated":isolated,"original_unchanged":intact,"linked":parent,"journals":files.len()}),
    )
}

pub(super) fn row41() -> Seen {
    let t = Trial::new("rename", json!({}));
    for index in 0..2 {
        io(fixture(&t.product, index, 2, false))?;
    }
    let mut active = t.product.new_chat()?;
    exchange(&t, &mut active, "visible41", "saved41")?;
    let id = t.session()?;
    let mut list = t.product.new_chat()?;
    list.send(PICKER);
    list.see(4.0, PICKER_READY)?;
    list.see(4.0, "saved k001x")?;
    run(&t.product, &["rename", &id, "named41", "--json"])?;
    list.see(5.0, "named41")?;
    let all = run(&t.product, &["list", "--all", "--json"])?;
    let json: Value = serde_json::from_str(&all).map_err(|e| e.to_string())?;
    let rows = json.as_array().or(json["sessions"].as_array()).ok_or("invalid list")?;
    let renamed = rows
        .iter()
        .filter(|r| r["activeSessionId"] == id && r.as_object().is_some_and(|o| o.values().any(|v| v == "named41")))
        .count()
        == 1;
    list.send(b"k001x");
    list.wait(3.0, |s| s.contains("saved k001x") && !s.contains("named41") && !s.contains("saved k000x"))?;
    list.send(ENTER);
    list.see(5.0, &tail_of(1))?;
    let request = exchange(&t, &mut active, "check41", "still41")?;
    let live = messages(&request).iter().any(|m| text_of(m) == "saved41");
    verdict(
        renamed && live && rows.len() >= 3,
        json!({"renamed":renamed,"live":live,"listed":rows.len(),"searched":true}),
    )
}

fn html_data(html: &str) -> Option<Value> {
    let (_, data) = html.split_once(r#"<script id="session-data" type="application/json">"#)?;
    let data = data.split_once("</script>")?.0.trim().trim_matches('"');
    serde_json::from_slice(&openssl::base64::decode_block(data).ok()?).ok()
}

pub(super) fn row42() -> Seen {
    let t = Trial::new("export", json!({}));
    let mut chat = t.product.new_chat()?;
    let answer = "<script>example42</script>";
    exchange(&t, &mut chat, "export42", answer)?;
    let source = one_file(&t)?;
    let file = t.product.project.join("saved42.jsonl");
    local(&t, &mut chat, "/export saved42.jsonl")?;
    require(until(4.0, || file.exists()), &format!("no JSONL export: {}", short(&compact(&chat.text()))))?;
    let rows = journal(&io(fs::read(&file))?)?;
    let data = count(&rows, "user", "export42") == 1 && count(&rows, "assistant", answer) == 1;
    quit(&mut chat)?;
    t.product.shutdown()?;
    let page = t.product.project.join("page42.html");
    run(&t.product, &["session", "export", path_str(&source)?, path_str(&page)?])?;
    let html = io(fs::read_to_string(page))?;
    let encoded = !html.contains(answer) && html_data(&html).is_some_and(|v| v.to_string().contains(answer));
    let dest = Trial::new("import", json!({}));
    let mut other = dest.product.new_chat()?;
    local(&dest, &mut other, &format!("/import {}", path_str(&file)?))?;
    other.wait(4.0, |s| s.contains("Replace current session with") || s.contains(answer))?;
    if other.text().contains("Replace current session with") {
        other.send(ENTER);
    }
    other.see(6.0, answer)?;
    let r = exchange(&dest, &mut other, "after42", "verified42")?;
    let turns: Vec<_> = messages(&r)
        .iter()
        .filter(|m| matches!(m["role"].as_str(), Some("user" | "assistant")))
        .map(text_of)
        .filter(|s| !s.starts_with("[harness-digest]\n"))
        .collect();
    let restored = turns.ends_with(&["export42".into(), answer.into(), "after42".into()]);
    verdict(
        data && encoded && restored && dest.provider.log().len() == 1,
        json!({"jsonl":data,"html_safe":encoded,"round_trip":restored,"messages":turns.len()}),
    )
}

pub(super) fn row49() -> Seen {
    let t = Trial::new("idle", json!({"idleEvictionMinutes":1}));
    let mut chat = t.product.new_chat()?;
    let set = t.cell(&mut chat, "save49", "keep49 = 4907\nprint('set49')")?;
    require(set.contains("set49"), "failed to set Python variable")?;
    let worker = t.only(Role::Session)?;
    let py = t.only(Role::Python)?;
    let file = one_file(&t)?;
    let start = Instant::now();
    quit(&mut chat)?;
    let gone = until(120.0, || !alive(worker) && !alive(py));
    let elapsed = start.elapsed().as_secs_f64();
    require(gone, "idle worker or interpreter still alive after 120 seconds")?;
    let mut next = t.product.resume(path_str(&file)?)?;
    next.see(10.0, "save49-answered")?;
    let restored = t.cell(&mut next, "read49", "print('restored49', keep49)")?;
    let fresh = t.only(Role::Session)? != worker && t.only(Role::Python)? != py;
    verdict(
        fresh
            && (55.0..=121.0).contains(&elapsed)
            && restored.trim() == "restored49 4907"
            && t.provider.log().len() == 4,
        json!({"idle_seconds":elapsed,"fresh":fresh,"restored":short(&restored)}),
    )
}

// The worker may still be appending the answer after the provider finishes.
fn wait_for_answer(
    deadline: Instant,
    answer: &str,
    mut read: impl FnMut() -> Result<Vec<u8>, String>,
) -> Result<bool, String> {
    while Instant::now() < deadline {
        let bytes = read()?;
        if bytes.ends_with(b"\n") {
            let n = count(&journal(&bytes)?, "assistant", answer);
            if n != 0 {
                return Ok(n == 1 && Instant::now() <= deadline);
            }
        }
        std::thread::sleep(Duration::from_millis(10).min(deadline.saturating_duration_since(Instant::now())));
    }
    Ok(false)
}

pub(super) fn row50() -> Seen {
    let t = Trial::new("update", json!({}));
    let version = run(&t.product, &["--version"])?;
    let name = version.split_whitespace().last().ok_or("no version")?;
    require(name.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c)), "invalid version")?;
    let archive = t.product.project.join(format!("{}-{name}-linux-x64.tar.gz", crate::prime::ARCHIVE_NAME));
    io(fs::write(&archive, b"\x1f\x8b\x08\x00truncated"))?;
    let chat = half_answer(&t, "50", "hold50")?;
    let pid = t.only(Role::Session)?;
    let update =
        io(capture(t.product.command(&["update", "--archive", path_str(&archive)?]), b"", Duration::from_secs(30)))?;
    let reason = String::from_utf8_lossy(&update.stderr).to_lowercase();
    let refused = update.status.code().is_some_and(|n| n != 0 && n != 124)
        && ["gzip", "corrupt", "unpack", "extract", "invalid archive", "tar:"].iter().any(|s| reason.contains(s));
    let held = matches!(t.provider.log().as_slice(), [r] if r.ended.is_none());
    let answer = "first-50 half-50 second-50 end-50";
    // The last visible delta can precede both the end of the stream and the journal write.
    let deadline = Instant::now() + Duration::from_secs(10);
    let remaining = || deadline.saturating_duration_since(Instant::now()).as_secs_f64();
    t.provider.release("hold50");
    chat.see(remaining(), answer)?;
    let finished = t.provider.wait(remaining(), |log| !matches!(log, [r] if r.ended.is_none()))
        && matches!(t.provider.log().as_slice(), [r]
            if r.rule.as_deref() == Some("ask50") && matches!(r.ended, Some((_, false))));
    let mut file = None;
    let saved = finished && wait_for_answer(deadline, answer, || {
        if let Some(path) = &file {
            return io(fs::read(path));
        }
        match t.product.session_files().as_slice() {
            [] => Ok(Vec::new()),
            [path] => {
                file = Some(path.clone());
                io(fs::read(path))
            }
            _ => Err("multiple update journals".into()),
        }
    })?;
    let unchanged = run(&t.product, &["--version"])? == version && t.only(Role::Session)? == pid;
    let saved_once = if saved {
        let current = one_file(&t)?;
        Some(&current) == file.as_ref() && count(&journal(&io(fs::read(current))?)?, "assistant", answer) == 1
    } else {
        false
    };
    verdict(
        refused && held && unchanged && saved_once && t.provider.log().len() == 1,
        json!({"rejected_archive":refused,"during_turn":held,"unchanged":unchanged,"saved_once":saved_once,"exit":update.status.code()}),
    )
}

pub(super) fn row52() -> Seen {
    let cases = formats::APIS.map(|api| match formats::probe(api) {
        Ok(v) => v,
        Err(e) => json!({"api":api,"pass":false,"error":short(&e)}),
    });
    verdict(cases.iter().all(|v| v["pass"] == true), json!({"formats":cases}))
}

pub(super) fn row53() -> Seen {
    let (_, ca) = Provider::start_tls();
    let mut cases = vec![];
    for (tls12, wrong, trust) in
        [(false, false, false), (false, true, true), (false, false, true), (true, false, true), (true, true, true)]
    {
        let provider = ca.server(wrong, tls12);
        provider.on("trust53", vec![say("verified53")]);
        let p = Product::new("cert", &provider.url, json!({"retry":{"enabled":false}}));
        let mut cmd = p.command(&["-p", "trust53"]);
        cmd.env_remove("NODE_EXTRA_CA_CERTS");
        if trust {
            cmd.env("NODE_EXTRA_CA_CERTS", &ca.root_ca);
        }
        let out = io(capture(cmd, b"", Duration::from_secs(40)))?;
        let log = provider.log();
        let ok = if trust && !wrong {
            out.status.success()
                && String::from_utf8_lossy(&out.stdout).trim() == "verified53"
                && matches!(log.as_slice(),[r] if r.rule.as_deref()==Some("trust53") && r.sent.len()==1)
        } else {
            out.status.code().is_some_and(|c| c != 0 && c != 124) && log.is_empty() && out.stdout.is_empty()
        };
        cases.push(json!({"tls12_only":tls12,"wrong_host":wrong,"trusted":trust,"exit":out.status.code(),"requests":log.len(),"pass":ok}));
    }
    verdict(cases.iter().all(|v| v["pass"] == true), json!({"cases":cases}))
}

pub(super) fn row55() -> Seen {
    let t = Trial::new("backup", json!({}));
    let backup = Provider::start();
    config(&t.product, "models.json", |m| {
        let mut b = m["providers"]["parity"].clone();
        b["baseUrl"] = json!(backup.url);
        m["providers"]["backup55"] = b;
    })?;
    for _ in 0..8 {
        t.provider.on("fail55", vec![Part::Fail(503, "")]);
    }
    backup.on("fail55", vec![say("rescued55")]);
    let mut chat = t.product.new_chat()?;
    t.submit(&mut chat, "fail55", ENTER)?;
    let named = chat.wait(20.0, |s| s.contains("backup55") || s.contains("rescued55")).is_ok()
        && chat.text().contains("backup55");
    let answered = chat.see(5.0, "rescued55").is_ok();
    let attempts = t.provider.log();
    let fallback = backup.log();
    let bounded = attempts.len() == 4
        && attempts.iter().all(|r| r.failure_status == Some(503))
        && matches!(fallback.as_slice(),[r] if r.rule.as_deref()==Some("fail55") && r.at > attempts[3].at);
    let mut reset = false;
    let mut stopped = false;
    if answered {
        let first = exchange(&t, &mut chat, "reset55", "primary55")?;
        reset = first.body["model"] == "fake-1" && backup.log().len() == 1;
        t.provider.on("cancel55", vec![Part::Fail(503, "Retry-After: 2\r\n")]);
        t.submit(&mut chat, "cancel55", ENTER)?;
        require(
            t.provider.wait(4.0, |log| log.last().is_some_and(|r| r.failure_status == Some(503))),
            "no retry to cancel",
        )?;
        pause(0.2);
        t.product.stop_turn(&mut chat);
        pause(3.0);
        stopped = t.provider.log().len() == attempts.len() + 2 && backup.log().len() == 1;
    }
    verdict(
        answered && named && bounded && reset && stopped,
        json!({"primary":attempts.len(),"backup":fallback.len(),
        "answered":answered,"named":named,"bounded":bounded,"reset":reset,"cancelled":stopped}),
    )
}

pub(super) fn row56() -> Seen {
    let t = Trial::new("compact", json!({"compaction":{"enabled":true,"keepRecentTokens":512}}));
    config(&t.product, "models.json", |m| m["providers"]["parity"]["models"][0]["contextWindow"] = json!(64000))?;
    let mut chat = t.product.new_chat()?;
    let long = "old56 ".repeat(1800);
    for prompt in ["start56", "middle56", "later56"] {
        t.provider.on(prompt, vec![say(&long), say(" end56")]);
        t.submit(&mut chat, prompt, ENTER)?;
        t.provider.wait_for(prompt, 6.0).ok_or("missing history")?;
        chat.see(8.0, "end56")?;
        pause(0.25);
    }
    let file = one_file(&t)?;
    let old = io(fs::read(&file))?;
    require(count(&journal(&old)?, "assistant", &format!("{long} end56")) == 3, "missing long answers")?;
    let before = t.provider.log().last().ok_or("no initial context")?.body.to_string().len();
    for _ in 0..2 {
        t.provider.on("", vec![say("summary56")]);
    }
    local(&t, &mut chat, "/compact keep56")?;
    let saved = until(12.0, || fs::read_to_string(&file).is_ok_and(|s| s.contains("summary56")));
    let requests = t.provider.log();
    let summary = (4..=5).contains(&requests.len())
        && requests[3..].iter().all(|r| r.rule.is_some())
        && requests[3..].iter().any(|r| r.body.to_string().contains("old56") && r.body.to_string().contains("keep56"));
    let mut smaller = false;
    if saved {
        let next = exchange(&t, &mut chat, "after56", "continued56")?;
        smaller =
            next.body.to_string().len() < before && messages(&next).iter().any(|m| text_of(m).contains("summary56"));
    }
    let bytes = io(fs::read(file))?;
    let entries = journal(&bytes)?;
    let compactions: Vec<_> = entries
        .iter()
        .filter(|r| r["type"] == "compaction")
        .map(|r| short(r["summary"].as_str().unwrap_or("")))
        .collect();
    let retained = bytes.starts_with(&old)
        && compactions.len() == 1
        && compactions[0].contains("summary56")
        && !compactions[0].contains("UNSCRIPTED");
    verdict(
        saved && summary && smaller && retained,
        json!({"saved":saved,"summarized":summary,"smaller":smaller,
        "retained":retained,"prefix":bytes.starts_with(&old),"calls":requests.len(),"compactions":compactions}),
    )
}

fn json_lines(text: &str) -> Result<Vec<Value>, String> {
    text.lines().map(|l| serde_json::from_str(l).map_err(|e| e.to_string())).collect()
}

fn agent_card(p: &Product) -> Result<bool, String> {
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    let addr = io(io(TcpListener::bind("127.0.0.1:0"))?.local_addr())?;
    let mut term =
        Term::spawn(p.command(&["--mode", "a2a", "--a2a-host", "127.0.0.1", "--a2a-port", &addr.port().to_string()]))?;
    let start = Instant::now();
    let mut stream = loop {
        if let Ok(s) = TcpStream::connect(addr) {
            break s;
        }
        if term.exit(0.05).is_some() || start.elapsed().as_secs() > 5 {
            return Err("A2A listener did not start".into());
        }
    };
    io(stream.set_read_timeout(Some(Duration::from_secs(2))))?;
    io(write!(stream, "GET /.well-known/agent-card.json HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"))?;
    let mut raw = String::new();
    io(stream.take(512 * 1024).read_to_string(&mut raw))?;
    let (head, data) = raw.split_once("\r\n\r\n").ok_or("invalid agent card HTTP")?;
    let card: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
    Ok(head.starts_with("HTTP/1.1 200") && card["name"].is_string() && card["capabilities"]["streaming"] == true)
}

pub(super) fn row58() -> Seen {
    let t = Trial::new("modes", json!({}));
    t.provider.on("json58", vec![say("event58")]);
    let events = run(&t.product, &["-p", "--mode", "json", "json58"]).and_then(|s| json_lines(&s));
    let json_ok = events.as_ref().is_ok_and(|v| {
        v.iter().any(|m| {
            m["type"] == "message_end" && m["message"]["role"] == "assistant" && text_of(&m["message"]) == "event58"
        })
    });
    let mode = |name: &str, input: &str| {
        t.product.run(&["--mode", name], Some(input)).and_then(|o| output(o, name)).and_then(|s| json_lines(&s))
    };
    t.provider.on("rpc58", vec![say("reply58")]);
    let rpc = mode("rpc", "bad\n{\"type\":\"prompt\",\"id\":\"req58\",\"message\":\"rpc58\"}\n");
    let rpc_ok = rpc.as_ref().is_ok_and(|v| {
        v.iter().any(|m| m["success"] == false)
            && v.iter().any(|m| m["id"] == "req58" && m["success"] == true)
            && v.iter().any(|m| m["type"] == "message_end" && text_of(&m["message"]) == "reply58")
    });
    let acp = mode("acp", "{\"jsonrpc\":\"2.0\",\"id\":58,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1,\"clientCapabilities\":{}}}\n");
    let acp_ok = acp.as_ref().is_ok_and(|v| v.iter().any(|m| m["id"] == 58 && m["result"]["protocolVersion"] == 1));
    let a2a = agent_card(&t.product);
    let paired = matches!(t.provider.log().as_slice(),[a,b] if a.rule.as_deref()==Some("json58") && b.rule.as_deref()==Some("rpc58"));
    verdict(
        json_ok && rpc_ok && acp_ok && a2a == Ok(true) && paired,
        json!({"json":json_ok,"rpc":rpc_ok,"acp":acp_ok,"a2a":a2a.as_ref().ok(),"a2a_error":a2a.as_ref().err(),"paired":paired,
            "errors":[events.err(),rpc.err(),acp.err()]}),
    )
}

pub(super) fn row59() -> Seen {
    let t = Trial::new("goal", json!({}));
    for s in ["first59", "second59", "closed59"] {
        t.provider.on("", vec![say(s)]);
    }
    let response = t.product.print("start59", &["--goal", "objective59", "--goal-token-budget", "150"], None)?;
    let requests = t.provider.log();
    let budget = matches!(requests.as_slice(),[first,second,last] if first.tail.contains("start59")
        && second.tail.contains("objective59") && second.tail.contains("[goal: continuation]")
        && last.tail.contains("[goal: budget-limit]") && last.tail.contains("budget_limited"));
    let closed = response.status.success() && String::from_utf8_lossy(&response.stdout).contains("closed59");
    for s in ["try59", "giveup59"] {
        t.provider.on("", vec![say(s)]);
    }
    let out = t.product.print(
        "auto59",
        &[
            "--autonomous",
            "--autonomous-gate",
            "test -f missing59",
            "--autonomous-gate-retries",
            "1",
            "--autonomous-max-turns",
            "3",
        ],
        None,
    )?;
    let gate = out.status.code() == Some(1)
        && String::from_utf8_lossy(&out.stderr).contains("gate")
        && matches!(&t.provider.log()[requests.len()..],[a,b] if a.tail.contains("auto59") && b.tail.contains("gate-failed"));
    verdict(
        budget && closed && gate,
        json!({"automatic_turns":requests.len(),"budget":budget,"closed":closed,"gate":gate,
        "total":t.provider.log().len(),"exit":response.status.code()}),
    )
}

fn job_id(v: &Value, text: &str) -> Option<String> {
    match v {
        Value::Array(a) => a.iter().find_map(|x| job_id(x, text)),
        Value::Object(o) => {
            if o.values().any(|x| x == text) {
                if let Some(id) = v["id"].as_str().or(v["jobId"].as_str()) {
                    return Some(id.into());
                }
            }
            o.values().find_map(|x| job_id(x, text))
        }
        _ => None,
    }
}

pub(super) fn row60() -> Seen {
    let t = Trial::new("schedule", json!({}));
    let mut chat = t.product.new_chat()?;
    let id = t.session()?;
    let add = |delay, text: &str| -> Result<(), String> {
        let epoch = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs() + delay;
        let mut date = Command::new("date");
        date.args(["-u", "-d", &format!("@{epoch}"), "+%Y-%m-%dT%H:%M:%SZ"]);
        let iso = output(io(capture(date, b"", Duration::from_secs(2)))?, "date")?;
        run(&t.product, &["schedule", "add", &id, &format!("at {}", iso.trim()), "--", text])?;
        Ok(())
    };
    add(5u64, "skip60")?;
    let list = run(&t.product, &["schedule", "list", &id, "--json"])?;
    let jobs: Value = serde_json::from_str(&list).map_err(|e| e.to_string())?;
    let cancelled = job_id(&jobs, "skip60").ok_or_else(|| format!("job ID missing: {}", short(&list)))?;
    run(&t.product, &["schedule", "cancel", &cancelled])?;
    t.provider.on("ask60", vec![say("delivered60")]);
    let start = Instant::now();
    add(6u64, "ask60")?;
    quit(&mut chat)?;
    let detached = Instant::now();
    let request = t.provider.wait_for("ask60", 9.0).ok_or("scheduled request did not arrive")?;
    pause(1.0);
    let timely = request.at > detached && (4.8..=9.0).contains(&request.at.duration_since(start).as_secs_f64());
    let saved = count(&journal(&io(fs::read(one_file(&t)?))?)?, "assistant", "delivered60") == 1;
    let log = t.provider.log();
    verdict(
        timely && saved && log.len() == 1 && !request.tail.contains("skip60"),
        json!({"after_quit":request.at>detached,"delay_ms":ms(start,request.at),"calls":log.len(),"saved":saved}),
    )
}

// A local MCP peer. The result marker exists only on the server, not in the cell.
const ECHO: &str = r#"
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg: continue
    method = msg["method"]
    params = msg.get("params", {})
    if method == "initialize":
        result = dict(protocolVersion=params["protocolVersion"], capabilities={"tools":{}}, serverInfo={"name":"kit","version":"1"})
    elif method == "tools/list":
        result = {"tools":[{"name":"repeat61","description":"Echo a word","inputSchema":{"type":"object","properties":{"word":{"type":"string"}}}}]}
    elif method == "tools/call" and params["name"] == "repeat61":
        result = {"content":[{"type":"text","text":"returned61-"+params["arguments"]["word"]}]}
    else:
        result = {}
    print(json.dumps(dict(jsonrpc="2.0", id=msg["id"], result=result)), flush=True)
"#;

pub(super) fn row61() -> Seen {
    let t = Trial::new("mcp", json!({}));
    let server = t.product.project.join("echo61.py");
    io(fs::write(&server, ECHO))?;
    run(&t.product, &["mcp", "add", "local61", "--", "python3", "-I", path_str(&server)?])?;
    let listed = run(&t.product, &["mcp", "list"])?.contains("local61");
    let mut chat = t.product.new_chat()?;
    let tools = t.cell(&mut chat, "tools61", "print(await mcp.list_tools('local61'))")?;
    let answer = t.cell(&mut chat, "call61", "print(await mcp.call_tool('local61','repeat61',{'word':'input61'}))")?;
    quit(&mut chat)?;
    t.product.shutdown()?;
    let stopped = until(5.0, || !processes().iter().any(|p| p.command.contains("echo61.py")));
    run(&t.product, &["mcp", "remove", "local61"])?;
    let removed = !run(&t.product, &["mcp", "list"])?.contains("local61");
    verdict(
        listed && tools.contains("repeat61") && answer.contains("returned61-input61") && stopped && removed,
        json!({"listed":listed,"tools":short(&tools),"answer":short(&answer),"stopped":stopped,"removed":removed}),
    )
}

pub(super) fn row62() -> Seen {
    use std::io::{BufRead, BufReader, Read, Write};
    // Single-purpose fixture: terminate only this CONNECT locally. Never contact an upstream.
    let socket = io(std::net::TcpListener::bind("127.0.0.1:0"))?;
    io(socket.set_nonblocking(true))?;
    let proxy = format!("http://{}", io(socket.local_addr())?);
    let (ca, tls) = crate::provider::TempCaPaths::search_server();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || -> Option<()> {
        let start = Instant::now();
        for status in [200, 500] {
            let mut stream = loop {
                if let Ok((s, _)) = socket.accept() {
                    break s;
                }
                if start.elapsed() > Duration::from_secs(45) {
                    return None;
                }
                pause(0.02);
            };
            stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
            let mut headers = vec![];
            while !headers.ends_with(b"\r\n\r\n") && headers.len() < 8192 {
                let mut byte = [0];
                stream.read_exact(&mut byte).ok()?;
                headers.push(byte[0]);
            }
            if !headers.starts_with(b"CONNECT google.serper.dev:443 HTTP/1.") {
                return None;
            }
            stream.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").ok()?;
            let mut reader = BufReader::new(tls.accept(stream).ok()?);
            let mut auth = 0;
            let mut len = 0;
            let mut line = String::new();
            reader.read_line(&mut line).ok()?;
            if !line.starts_with("POST /search HTTP/1.") {
                return None;
            }
            for _ in 0..64 {
                line.clear();
                reader.read_line(&mut line).ok()?;
                if line == "\r\n" {
                    break;
                }
                let (key, value) = line.split_once(':')?;
                if key.eq_ignore_ascii_case("x-api-key") && value.trim() == "marker62" {
                    auth += 1;
                }
                if key.eq_ignore_ascii_case("content-length") {
                    len = value.trim().parse::<usize>().ok()?;
                }
            }
            if len > 4096 {
                return None;
            }
            let mut bytes = vec![0; len];
            reader.read_exact(&mut bytes).ok()?;
            let body: Value = serde_json::from_slice(&bytes).ok()?;
            tx.send(
                auth == 1
                    && body["q"] == if status == 200 { "q62" } else { "bad62" }
                    && !body.to_string().contains("marker62"),
            )
            .ok()?;
            let data = if status == 200 {
                r#"{"organic":[{"title":"title62","link":"https://item.invalid/62","snippet":"snippet62"}]}"#
            } else {
                "broken62"
            };
            write!(reader.get_mut(),"HTTP/1.1 {status} Scripted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",data.len()).ok()?;
        }
        Some(())
    });
    let mut t = Trial::new("search", json!({"bundledSkills":{"websearch":true}}));
    t.product.extra_env = vec![
        ("SERPER_API_KEY", "marker62".into()),
        ("HTTPS_PROXY", proxy.into()),
        ("SSL_CERT_FILE", ca.root_ca.clone().into()),
        ("NODE_EXTRA_CA_CERTS", ca.root_ca.clone().into()),
    ];
    let mut chat = t.product.new_chat()?;
    let good = t.cell(&mut chat, "search62", "print(await websearch('q62'))")?;
    let bad = t.cell(&mut chat, "error62", "print(await websearch('bad62'))")?;
    let requests = rx.try_iter().collect::<Vec<_>>();
    let content = ["title62", "https://item.invalid/62", "snippet62"].iter().all(|w| good.contains(w));
    verdict(
        content
            && requests == [true, true]
            && bad.contains("Error searching for 'bad62'")
            && bad.contains("500")
            && !good.contains("marker62")
            && !bad.contains("marker62"),
        json!({"requests":requests,"result":content,"http_error":bad.contains("500"),"missing_function":good.contains("NameError")}),
    )
}

fn system(r: &Request) -> String {
    messages(r)
        .iter()
        .filter(|m| matches!(m["role"].as_str(), Some("system" | "developer")))
        .map(text_of)
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn row63() -> Seen {
    let t = Trial::new("skills", json!({}));
    io(fs::write(t.product.project.join("AGENTS.md"), "project63"))?;
    let skills = t.product.agent.join("skills");
    for (name, body) in [
        ("good63", "---\nname: good63\ndescription: discover63\n---\nbody63\n"),
        ("broken63", "---\nname: [broken\n---\n"),
    ] {
        let dir = skills.join(name);
        io(fs::create_dir_all(&dir))?;
        io(fs::write(dir.join("SKILL.md"), body))?;
    }
    let mut chat = t.product.new_chat()?;
    let first = exchange(&t, &mut chat, "open63", "ready63")?;
    let context = system(&first);
    let found = context.contains("project63")
        && context.contains("good63")
        && context.contains("discover63")
        && !context.contains("body63");
    let warning = chat.text().contains("broken63");
    t.provider.on("body63", vec![say("loaded63")]);
    local(&t, &mut chat, "/skill:good63 extra63")?;
    chat.see(5.0, "loaded63")?;
    let loaded = matches!(t.provider.log().as_slice(),[_,r] if r.tail.contains("body63") && r.tail.contains("extra63"));
    verdict(found && warning && loaded, json!({"discovered":found,"broken_reported":warning,"expanded":loaded}))
}

fn prompt_lines(s: &str) -> Vec<&str> {
    s.trim().lines().filter(|l| !l.starts_with("Conversation log: ")).collect()
}

pub(super) fn row64() -> Seen {
    let t = Trial::new("prompt", json!({}));
    io(fs::write(t.product.root.join("AGENTS.md"), "parent64"))?;
    io(fs::write(t.product.project.join("AGENTS.md"), "local64"))?;
    let raw =
        run(&t.product, &["prompt", "--json", "--model", "parity/fake-1", "--cwd", path_str(&t.product.project)?])?;
    let view: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let preview = view["prompt"].as_str().ok_or("missing assembled prompt")?;
    let clean =
        t.product.session_files().is_empty() && t.provider.log().is_empty() && with_role(Role::Session).is_empty();
    let layered = view["segments"].as_array().is_some_and(|a| a.len() >= 2)
        && preview.contains("local64")
        && preview.contains("parent64");
    let mut chat = t.product.new_chat()?;
    let a = exchange(&t, &mut chat, "with64", "ack64")?;
    quit(&mut chat)?;
    t.product.shutdown()?;
    t.provider.on("without64", vec![say("excluded64")]);
    require(
        output(t.product.print("without64", &["--no-context-files"], None)?, "opt-out")?.trim() == "excluded64",
        "no model answer",
    )?;
    let log = t.provider.log();
    let [_, b] = log.as_slice() else {
        return Err("expected two requests".into());
    };
    let same = prompt_lines(preview) == prompt_lines(&system(&a));
    let actual = system(&a);
    let first_difference = prompt_lines(preview).iter().zip(prompt_lines(&actual)).position(|(x, y)| *x != y);
    let hidden = !system(b).is_empty() && !system(b).contains("local64") && !system(b).contains("parent64");
    verdict(
        clean && layered && same && hidden,
        json!({"no_side_effects":clean,"layers":layered,"equal":same,"opt_out":hidden,"first_different_line":first_difference}),
    )
}

pub(super) fn row65() -> Seen {
    let t = Trial::new("factory", json!({}));
    let mut chat = t.product.new_chat()?;
    let denied = t.cell(&mut chat, "disabled65", "await rlm.factory.run('absent65')")?;
    let refused =
        denied.contains("factory is disabled") && denied.contains("/factory on") && with_role(Role::Session).len() == 1;
    local(&t, &mut chat, "/factory on")?;
    let enabled = t.cell(&mut chat, "enabled65", "await rlm.factory.run('absent65')")?;
    let checked = enabled.contains("absent65")
        && !enabled.contains("factory is disabled")
        && ["not found", "unknown", "no such", "not exist"].iter().any(|s| enabled.to_lowercase().contains(s));
    verdict(
        refused && checked && t.provider.log().len() == 4,
        json!({"default_refusal":refused,"enabled_validation":checked,"reply":short(&enabled)}),
    )
}

pub(super) fn row67() -> Seen {
    let t = Trial::new("health", json!({}));
    let chat = half_answer(&t, "67", "hold67")?;
    let worker = t.only(Role::Session)?;
    let door = t.only(Role::Door)?;
    let socket = t.product.root.join("door.sock");
    let live = run(&t.product, &["status"])?;
    let before = live.contains("current") && live.contains(&door.to_string()) && socket.exists();
    run(&t.product, &["doctor", "--fix"])?;
    require(alive(worker) && alive(door) && socket.exists(), "doctor disrupted a live service")?;
    kill(door);
    require(until(2.0, || !alive(door)), "manager did not exit")?;
    let dead = run(&t.product, &["status"])?;
    let reported = dead.contains("unreachable") || dead.contains("orphan-file");
    let fix = run(&t.product, &["doctor", "--fix"])?;
    let cleaned = !socket.exists() && fix.contains("reaped");
    t.provider.release("hold67");
    let answered = chat.see(8.0, "first-67 half-67 second-67 end-67").is_ok();
    let preserved = alive(worker) && t.provider.log().len() == 1 && answered;
    verdict(
        before && reported && cleaned && preserved,
        json!({"healthy":before,"reported_dead":reported,"stale_removed":cleaned,"preserved":preserved}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const ANSWER: &[u8] = b"{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":\"done\"}}\n";

    #[test]
    fn update_waits_for_a_complete_answer_within_the_original_deadline() {
        let mut snapshots = [b"".as_slice(), b"{}\n", &ANSWER[..ANSWER.len() - 1], ANSWER].into_iter();
        let deadline = Instant::now() + Duration::from_secs(2);
        assert!(wait_for_answer(deadline, "done", || Ok(snapshots.next().unwrap().to_vec())).unwrap());
        assert!(snapshots.next().is_none());
        assert!(!wait_for_answer(Instant::now(), "done", || panic!("late read")).unwrap());
    }

    #[test]
    fn update_rejects_duplicates_and_corrupt_complete_records() {
        let deadline = Instant::now() + Duration::from_secs(2);
        assert!(!wait_for_answer(deadline, "done", || Ok(ANSWER.repeat(2))).unwrap());
        assert!(wait_for_answer(deadline, "done", || Ok(b"broken\n".to_vec())).is_err());
    }

    #[test]
    fn html_must_carry_the_actual_encoded_transcript() {
        let data = openssl::base64::encode_block(br#"{"turn":"<script>example42</script>"}"#);
        let page = format!(r#"<script id="session-data" type="application/json">{data}</script>"#);
        assert_eq!(html_data(&page).unwrap()["turn"], "<script>example42</script>");
        assert!(html_data(&page.replace("session-data", "other")).is_none());
        assert!(html_data(&page.replace(&data, "garbage")).is_none());
        assert!(html_data("example42").is_none());
    }

    #[test]
    fn scroll_order_distinguishes_questions_answers_and_other_chats() {
        let screen =
            "› question 42 of session 35\nanswer 42 of session 35\nanswer 42 of session 36\nquestion 43 of session 35";
        assert_eq!(numbers35(screen), [84, 85, 86]);
        assert_eq!(numbers35(&tail_of(35)), [4999]);
        assert!(numbers35("answer 9999 of session 35").is_empty());
    }

    #[test]
    fn cancelled_id_belongs_to_the_matching_job() {
        let jobs =
            json!({"id":"parent","jobs":[{"id":"other","prompt":"ask60"},{"jobId":"correct","prompt":"skip60"}]});
        assert_eq!(job_id(&jobs, "skip60").as_deref(), Some("correct"));
        assert_eq!(job_id(&jobs, "skip"), None);
    }

    #[test]
    fn preview_normalization_only_removes_the_log_location() {
        let a = "alpha\nConversation log: first\nbeta";
        assert_eq!(prompt_lines(a), prompt_lines("alpha\nConversation log: second\nbeta"));
        assert_ne!(prompt_lines(a), prompt_lines("beta\nalpha"));
        assert_ne!(prompt_lines(a), prompt_lines("alpha\nbeta\nextra"));
    }

    #[test]
    fn malformed_event_stream_has_no_json_receipt() {
        assert!(json_lines("{}\nnot-json").is_err());
        assert_eq!(json_lines("{}\n{}").unwrap().len(), 2);
    }
}
