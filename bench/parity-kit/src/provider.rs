//! A scripted OpenAI chat-completions server on loopback.
use openssl::ssl::{SslAcceptor, SslFiletype, SslMethod, SslVersion};
use std::path::PathBuf;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
#[allow(dead_code)] // Script vocabulary also used by upcoming parity checks.
pub enum Part {
    Raw(Vec<u8>),
    Converse(Vec<u8>),
    HoldAfterDone(&'static str),
    Think(String),
    MistralThink(String),
    Tool(String, Value),
    /// One text delta.
    Say(String),
    /// A call of the product's code tool: the code and any further arguments.
    Cell(String, Value),
    /// Keep the stream open until `release(name)`.
    Hold(&'static str),
    Sleep(u64),
    /// Answer with this status and header line instead of a stream.
    Fail(u16, &'static str),
    /// Drop the connection in the middle of the stream.
    Cut,
}

pub fn say(text: &str) -> Part {
    Part::Say(text.into())
}

pub fn cell(code: &str) -> Part {
    Part::Cell(code.into(), json!({}))
}

#[derive(Clone, Debug)]
pub struct Request {
    pub at: Instant,
    pub body: Value,
    /// The text of every message after the last assistant message: what is new in this request.
    pub tail: String,
    /// The needle of the rule that answered; None means that the script did not expect this request.
    pub rule: Option<String>,
    /// When each part of the answer was written.
    pub sent: Vec<Instant>,
    pub failure_status: Option<u16>,
    pub marker_header: bool,
    /// The path of a POST request without its query.
    pub route: String,
    pub transport: &'static str,
    /// Content-Type and Accept.
    pub media: [String; 2],
    /// When the stream ended, and whether the product hung up first.
    pub ended: Option<(Instant, bool)>,
}

struct Rule {
    needle: String,
    parts: Vec<Part>,
    used: bool,
}

#[derive(Default)]
struct State {
    closed: bool,
    log: Vec<Request>,
    rules: Vec<Rule>,
    open: HashSet<String>,
}

/// Files live only as long as this owner. The listener loads its identity into memory.
pub struct TempCaPaths {
    dir: PathBuf,
    pub root_ca: PathBuf,
    pub leaf: PathBuf,
    pub wrong_leaf: PathBuf,
}

impl Drop for TempCaPaths {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl TempCaPaths {
    fn generate() -> Self {
        Self::issue_for("subjectAltName=DNS:localhost,IP:127.0.0.1")
    }

    pub fn search_server() -> (Self, SslAcceptor) {
        let ca = Self::issue_for("subjectAltName=DNS:google.serper.dev");
        let listener = ca.acceptor(false, false);
        (ca, listener)
    }

    fn issue_for(names: &str) -> Self {
        let dir = nix::unistd::mkdtemp(&std::env::temp_dir().join("parity-tls-XXXXXX")).unwrap();
        let paths = Self { root_ca: dir.join("ca.crt"), leaf: dir.join("server.crt"), wrong_leaf: dir.join("wrong.crt"), dir };
        let issue = |subject: &str, section: &[&str], cert: &PathBuf, secret: &str| {
            let result = std::process::Command::new("openssl").current_dir(&paths.dir)
                .args(["req", "-new", "-x509", "-days", "1", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
                       "-nodes", "-subj", subject, "-keyout", secret, "-out"]).arg(cert).args(section).output().unwrap();
            assert!(result.status.success(), "certificate generation: {}", String::from_utf8_lossy(&result.stderr));
        };
        issue("/CN=Parity test CA", &["-addext", "basicConstraints=critical,CA:TRUE",
              "-addext", "keyUsage=critical,keyCertSign"], &paths.root_ca, "issuer.secret");
        for (host, san, path, secret) in [
            ("/CN=localhost", names, &paths.leaf, "server.secret"),
            ("/CN=wrong.invalid", "subjectAltName=DNS:wrong.invalid", &paths.wrong_leaf, "wrong.secret"),
        ] {
            issue(host, &["-CA", "ca.crt", "-CAkey", "issuer.secret", "-addext", "basicConstraints=CA:FALSE",
                  "-addext", "extendedKeyUsage=serverAuth", "-addext", san], path, secret);
        }
        paths
    }

    pub fn serve(&self, wrong_host: bool) -> Provider {
        self.server(wrong_host, false)
    }
    pub fn server(&self, wrong_host: bool, tls12: bool) -> Provider {
        Provider::listen(Some(self.acceptor(wrong_host, tls12)))
    }
    fn acceptor(&self, wrong_host: bool, tls12: bool) -> SslAcceptor {
        let (cert, secret) = if wrong_host { (&self.wrong_leaf, "wrong.secret") } else { (&self.leaf, "server.secret") };
        let mut tls = SslAcceptor::mozilla_intermediate_v5(SslMethod::tls_server()).unwrap();
        tls.set_min_proto_version(Some(SslVersion::TLS1_2)).unwrap();
        if tls12 { tls.set_max_proto_version(Some(SslVersion::TLS1_2)).unwrap(); }
        tls.set_certificate_file(cert, SslFiletype::PEM).unwrap();
        tls.set_private_key_file(self.dir.join(secret), SslFiletype::PEM).unwrap();
        tls.check_private_key().unwrap();
        tls.build()
    }
}

#[derive(Clone)]
pub struct Provider {
    pub url: String,
    shared: Arc<(Mutex<State>, Condvar)>,
    owner: Option<Arc<Listener>>,
}

struct Listener(std::net::SocketAddr, Arc<(Mutex<State>, Condvar)>);

impl Drop for Listener {
    fn drop(&mut self) {
        self.1.0.lock().unwrap().closed = true;
        // Wake the blocking accept without polling between requests.
        let _ = TcpStream::connect_timeout(&self.0, Duration::from_secs(1));
    }
}

impl Provider {
    pub fn start() -> Self { Self::listen(None) }

    #[allow(dead_code)]
    pub fn start_tls() -> (Self, TempCaPaths) {
        let paths = TempCaPaths::generate();
        (paths.serve(false), paths)
    }

    fn listen(tls: Option<SslAcceptor>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind the provider");
        let addr = listener.local_addr().unwrap();
        let scheme = if tls.is_some() { "https" } else { "http" };
        let server = Self { url: format!("{scheme}://{addr}/v1"), shared: Arc::default(), owner: None };
        let mut provider = server.clone();
        provider.owner = Some(Arc::new(Listener(addr, Arc::clone(&server.shared))));
        std::thread::spawn(move || {
            for socket in listener.incoming().flatten() {
                if server.shared.0.lock().unwrap().closed { break; }
                let server = server.clone();
                let tls = tls.clone();
                std::thread::spawn(move || {
                    let _ = socket.set_nodelay(true);
                    let _ = socket.set_read_timeout(Some(Duration::from_secs(30)));
                    let _ = socket.set_write_timeout(Some(Duration::from_secs(30)));
                    if let Some(tls) = tls {
                        if let Ok(mut stream) = tls.accept(&socket) {
                            server.serve(&mut stream, &socket);
                            let _ = stream.shutdown();
                        }
                    } else {
                        server.serve(&socket, &socket);
                    }
                });
            }
        });
        provider
    }

    /// Answer one request whose new messages contain `needle`. Rules are used once, in the order they were added.
    pub fn on(&self, needle: &str, parts: Vec<Part>) {
        self.edit(|state| state.rules.push(Rule { needle: needle.into(), parts, used: false }));
    }

    pub fn release(&self, name: &str) {
        self.edit(|state| state.open.insert(name.into()));
    }

    pub fn log(&self) -> Vec<Request> {
        self.shared.0.lock().unwrap().log.clone()
    }

    /// The requests so far whose new messages contain `needle`.
    pub fn with(&self, needle: &str) -> Vec<Request> {
        self.log().into_iter().filter(|request| request.tail.contains(needle)).collect()
    }

    /// Wait until `enough` accepts the log. False when the time ran out.
    pub fn wait(&self, seconds: f64, enough: impl Fn(&[Request]) -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs_f64(seconds);
        let mut state = self.shared.0.lock().unwrap();
        loop {
            if enough(&state.log) {
                return true;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            state = self.shared.1.wait_timeout(state, left).unwrap().0;
        }
    }

    pub fn wait_for(&self, needle: &str, seconds: f64) -> Option<Request> {
        self.wait(seconds, |log| log.iter().any(|request| request.tail.contains(needle)));
        self.with(needle).into_iter().next()
    }

    fn edit<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        let result = change(&mut self.shared.0.lock().unwrap());
        self.shared.1.notify_all();
        result
    }

    fn serve(&self, stream: impl Read + Write, socket: &TcpStream) {
        let mut reader = BufReader::new(stream);
        loop {
            let (mut line, mut length) = (String::new(), 0);
            let mut route = String::new();
            let mut media = [String::new(), String::new()];
            let mut h2 = None;
            let mut upgrade = false;
            let mut marker_header = false;
            let (mut auth_count, mut markers) = (0, 0);
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    return;
                }
                if line == "PRI * HTTP/2.0\r\n" {
                    let Some((id, head, body)) = read_converse(&mut reader) else { return; };
                    let field = |name: &str| head.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()).unwrap_or_default();
                    if field(":method") == "POST" { route = bare(&field(":path")); }
                    media = ["content-type", "accept"].map(field);
                    h2 = Some((id, body));
                    break;
                }
                if line == "\r\n" { break; }
                markers += line.matches("kit-marker-14").count();
                if line.starts_with("GET ") { upgrade = true; }
                if let Some(path) = line.strip_prefix("POST ").and_then(|s| s.split_whitespace().next()) {
                    route = bare(path);
                }
                if let Some((k, v)) = line.split_once(':') {
                    if k.eq_ignore_ascii_case("authorization") {
                        auth_count += 1;
                        marker_header = v.trim() == "Bearer kit-marker-14";
                    }
                    if k.eq_ignore_ascii_case("content-type") { media[0] = v.trim().into(); }
                    if k.eq_ignore_ascii_case("accept") { media[1] = v.trim().into(); }
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap_or(0);
                }
            }
            if upgrade {
                // Decline WebSocket negotiation without consuming the queued SSE response.
                let _ = reader.get_mut().write_all(b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                return;
            }
            let transport = if h2.is_some() { "h2" } else { "http/1.1" };
            let (stream_id,body) = if let Some(request) = h2 { request } else {
                if length > 8*1024*1024 { return; }
                let mut body = vec![0; length];
                if reader.read_exact(&mut body).is_err() { return; }
                (0,body)
            };
            let at = Instant::now();
            let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let tail = new_text(&body);
            let (index, parts) = self.edit(|state| {
                let rule = state.rules.iter_mut().find(|rule| !rule.used && tail.contains(&rule.needle));
                let (name, parts) = match rule {
                    Some(rule) => {
                        rule.used = true;
                        (Some(rule.needle.clone()), rule.parts.clone())
                    }
                    None => (None, vec![say("UNSCRIPTED")]),
                };
                let tool = body["tools"][0]["function"]["name"].as_str().unwrap_or("python_repl").to_string();
                state.log.push(Request { at, body, tail, route, transport, media, marker_header: marker_header && auth_count == 1 && markers == 1, rule: name, sent: vec![], failure_status: None, ended: None });
                (state.log.len() - 1, (parts, tool))
            });
            let finished = if let [Part::Converse(bytes)] = parts.0.as_slice() {
                send_converse(reader.get_mut(),stream_id,bytes).map(|_|false)
            } else {
                self.answer(&mut reader, socket, index, &parts.0, &parts.1)
            };
            self.edit(|state| state.log[index].ended = Some((Instant::now(), finished.is_err())));
            if !matches!(finished, Ok(true)) {
                return;
            }
        }
    }

    /// Ok(true) keeps the connection, Ok(false) closes it, Err means that the product hung up.
    fn answer<T: Read + Write>(&self, reader: &mut BufReader<T>, socket: &TcpStream,
                               index: usize, parts: &[Part], tool: &str) -> std::io::Result<bool> {
        let stream = reader.get_mut();
        if let Some(Part::Fail(status, header)) = parts.first() {
            let body = json!({"error": {"message": "scripted failure", "type": "scripted"}}).to_string();
            write!(stream, "HTTP/1.1 {status} Scripted\r\n{header}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len())?;
            self.edit(|state| {
                state.log[index].failure_status = Some(*status);
                state.log[index].sent.push(Instant::now());
            });
            return Ok(true);
        }
        // A raw script owns all framing. A raw part after a normal delta injects bytes mid-stream.
        let raw = matches!(parts.iter().find(|p| !matches!(p, Part::Sleep(_) | Part::Hold(_))), Some(Part::Raw(_)));
        if !raw {
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")?;
        }
        let mut calls = 0;
        let mut after_done = None;
        for part in parts {
            let stream = reader.get_mut();
            match part {
                Part::Raw(bytes) => stream.write_all(bytes)?,
                Part::Say(text) => event(stream, json!({"role": "assistant", "content": text}), None)?,
                Part::MistralThink(text) => event(stream, json!({"role":"assistant","content":[{"type":"thinking",
                    "thinking":[{"type":"text","text":text}]}]}), None)?,
                Part::Think(text) => event(stream, json!({"role": "assistant", "reasoning_content": text}), None)?,
                Part::Cell(_, _) | Part::Tool(_, _) => {
                    let (name, arguments) = match part {
                        Part::Tool(name, args) => (name.as_str(), args.to_string()),
                        Part::Cell(code, more) => {
                            let mut args = more.clone();
                            args["code"] = json!(code);
                            (tool, args.to_string())
                        }
                        _ => unreachable!(),
                    };
                    let call = json!({"index": calls, "id": format!("call-{index}-{calls}"), "type": "function",
                        "function": {"name": name, "arguments": arguments}});
                    event(stream, json!({"role": "assistant", "tool_calls": [call]}), None)?;
                    calls += 1;
                }
                Part::HoldAfterDone(name) => { after_done = Some(*name); break; }
                Part::Hold(name) => self.hold(reader, socket, Some(name), Duration::from_secs(600))?,
                Part::Sleep(ms) => self.hold(reader, socket, None, Duration::from_millis(*ms))?,
                Part::Cut => return Ok(false),
                Part::Fail(..) | Part::Converse(..) => unreachable!("a failure is the whole answer"),
            }
            self.edit(|state| state.log[index].sent.push(Instant::now()));
        }
        if raw { return Ok(false); }
        let stream = reader.get_mut();
        event(stream, json!({}), Some(if calls > 0 { "tool_calls" } else { "stop" }))?;
        let usage = json!({"id": "scripted", "object": "chat.completion.chunk", "created": 1, "model": "scripted", "choices": [],
            "usage": {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110}});
        chunk(stream, &format!("data: {usage}\n\n"))?;
        chunk(stream, "data: [DONE]\n\n")?;
        if let Some(name) = after_done {
            self.edit(|state| state.log[index].sent.push(Instant::now()));
            self.hold(reader, socket, Some(name), Duration::from_secs(60))?;
        }
        reader.get_mut().write_all(b"0\r\n\r\n")?;
        Ok(true)
    }

    /// Wait for the gate or the time, and notice when the product hangs up.
    fn hold<T: Read>(&self, reader: &mut BufReader<T>, stream: &TcpStream, gate: Option<&str>, limit: Duration) -> std::io::Result<()> {
        let end = Instant::now() + limit;
        stream.set_read_timeout(Some(Duration::from_millis(5)))?;
        let result = loop {
            let state = self.shared.0.lock().unwrap();
            if state.closed { break Err(std::io::ErrorKind::Interrupted.into()); }
            if gate.is_some_and(|name| state.open.contains(name)) || Instant::now() >= end {
                break Ok(());
            }
            drop(state);
            match reader.fill_buf() {
                Ok([]) => break Err(std::io::ErrorKind::ConnectionAborted.into()),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) if !matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => break Err(error),
                Ok(_) => std::thread::sleep(Duration::from_millis(5)),
                _ => {}
            }
        };
        stream.set_read_timeout(Some(Duration::from_secs(30)))?;
        result
    }
}

// One request per HTTP/2 connection, solely for the loopback ConverseStream fixture.
// Bound both the frame count and the body. The SDK opens a fresh connection on EOF.
type Fields = Vec<(String, String)>;
fn read_converse<T: Read + Write>(reader: &mut BufReader<T>) -> Option<(u32, Fields, Vec<u8>)> {
    let mut preface = [0;8];
    reader.read_exact(&mut preface).ok()?;
    if &preface != b"\r\nSM\r\n\r\n" { return None; }
    frame(reader.get_mut(),4,0,0,&[]).ok()?;
    let mut id = 0;
    let mut head = vec![];
    let mut data = vec![];
    for _ in 0..128 {
        let mut h = [0;9];
        reader.read_exact(&mut h).ok()?;
        let size = u32::from_be_bytes([0,h[0],h[1],h[2]]) as usize;
        if size > 16384 { return None; }
        let stream = u32::from_be_bytes(h[5..].try_into().ok()?);
        let mut packet = vec![0;size];
        reader.read_exact(&mut packet).ok()?;
        match h[3] {
            4 if h[4] & 1 == 0 => frame(reader.get_mut(),4,1,0,&[]).ok()?,
            // The whole block in one frame, without padding or priority.
            1 if stream != 0 && id == 0 && h[4] & 0x2c == 4 => (id, head) = (stream, fields(&packet)?),
            0 if id != 0 && stream == id && h[4] & 8 == 0 => {
                data.extend(packet);
                if h[4] & 1 != 0 { return Some((id,head,data)); }
            }
            1 | 3 | 7 | 9 => return None,
            _ => {}
        }
    }
    None
}

fn bare(path: &str) -> String { path.split('?').next().unwrap_or_default().into() }

/// Decode the HPACK block (RFC 7541) of the first request on a connection. Table names that no check reads stay empty.
fn fields(mut block: &[u8]) -> Option<Fields> {
    let (mut all, mut added) = (Fields::new(), Fields::new());
    while let Some(first) = block.first().copied() {
        let bits = match first { 0x80.. => 7, 0x40.. => 6, 0x20.. => 5, _ => 4 };
        let index = number(&mut block, bits)?;
        if bits == 5 { continue; } // a new size of the table
        let (name, value) = match index {
            0 => ("", ""),
            2 => (":method", "GET"),
            3 => (":method", "POST"),
            4 => (":path", "/"),
            5 => (":path", "/index.html"),
            19 => ("accept", ""),
            31 => ("content-type", ""),
            1..=61 => ("", ""),
            _ => added.iter().rev().nth(index - 62).map(|(k, v): &(String, String)| (k.as_str(), v.as_str()))?,
        };
        let mut field = (name.to_string(), value.to_string());
        if bits != 7 {
            if index == 0 { field.0 = text(&mut block)?; }
            field.1 = text(&mut block)?;
        }
        if bits == 6 { added.push(field.clone()); }
        all.push(field);
    }
    Some(all)
}

fn number(block: &mut &[u8], bits: u32) -> Option<usize> {
    let mut next = || { let (first, rest) = block.split_first()?; *block = rest; Some(usize::from(*first)) };
    let limit = (1 << bits) - 1;
    let mut value = next()? & limit;
    if value < limit { return Some(value); }
    for shift in [0, 7, 14] {
        let byte = next()?;
        value += (byte & 127) << shift;
        if byte < 128 { return Some(value); }
    }
    None
}

fn text(block: &mut &[u8]) -> Option<String> {
    let coded = block.first()? & 128 != 0;
    let size = number(block, 7)?;
    let (bytes, rest) = (block.get(..size)?, block.get(size..)?);
    *block = rest;
    if coded { huffman(bytes) } else { String::from_utf8(bytes.into()).ok() }
}

/// The code is canonical, so the length of each character gives its bits. Other bytes than printable ones are an error.
fn huffman(bytes: &[u8]) -> Option<String> {
    // In base 36, from the space to the tilde.
    const LENGTHS: &str = "6aacd68baa8b8666555666666678f6cad67777777777777777777777878djde6f56565666577666567655677777fbed";
    let mut order: Vec<_> = LENGTHS.chars().filter_map(|n| n.to_digit(36)).zip(' '..='~').collect();
    order.push((13, '\0'));
    order.sort();
    let (mut next, mut last) = (0u32, 0);
    let codes: HashMap<_, _> = order.into_iter().map(|(length, c)| {
        next <<= length - last;
        last = length;
        next += 1;
        ((length, next - 1), c)
    }).collect();
    let (mut out, mut length, mut code) = (String::new(), 0, 0u32);
    for bit in bytes.iter().flat_map(|byte| (0..8).rev().map(move |at| u32::from(byte >> at & 1))) {
        (length, code) = (length + 1, code << 1 | bit);
        if length > 19 { return None; }
        if let Some(c) = codes.get(&(length, code)) {
            out.push(*c);
            (length, code) = (0, 0);
        }
    }
    // Fewer than eight ones fill the last byte.
    (length < 8 && code + 1 == 1 << length).then_some(out)
}

pub fn frame(w: &mut impl Write, kind:u8, flags:u8, stream:u32, payload:&[u8]) -> std::io::Result<()> {
    w.write_all(&(payload.len() as u32).to_be_bytes()[1..])?;
    w.write_all(&[kind,flags])?;
    w.write_all(&stream.to_be_bytes())?;
    w.write_all(payload)
}

fn send_converse(w:&mut impl Write, id:u32, data:&[u8]) -> std::io::Result<()> {
    let mime=b"application/vnd.amazon.eventstream";
    if id == 0 {
        // The request came over HTTP/1.1, so the answer does too.
        write!(w, "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            String::from_utf8_lossy(mime), data.len())?;
        return w.write_all(data);
    }
    // HPACK static :status 200 and literal content-type (indexed name 31).
    let mut fields=vec![0x88,0x0f,0x10,mime.len() as u8];
    fields.extend(mime);
    frame(w,1,4,id,&fields)?;
    frame(w,0,1,id,data)?;
    frame(w,7,0,0,&[id.to_be_bytes(),[0;4]].concat())
}

fn event(stream: &mut impl Write, delta: Value, finish: Option<&str>) -> std::io::Result<()> {
    let data = json!({"id": "scripted", "object": "chat.completion.chunk", "created": 1, "model": "scripted",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]});
    chunk(stream, &format!("data: {data}\n\n"))
}

fn chunk(stream: &mut impl Write, text: &str) -> std::io::Result<()> {
    stream.write_all(format!("{:x}\r\n{text}\r\n", text.len()).as_bytes())
}

fn new_text(body: &Value) -> String {
    let empty = vec![];
    let messages = body["messages"].as_array().unwrap_or(&empty);
    let start = messages.iter().rposition(|message| message["role"] == "assistant").map_or(0, |at| at + 1);
    let new = messages[start..].iter().filter(|message| !matches!(message["role"].as_str(), Some("system" | "developer")));
    new.map(text_of).collect::<Vec<_>>().join("\n")
}

/// The plain text of one message, whose content is a string or a list of blocks.
pub fn text_of(message: &Value) -> String {
    match &message["content"] {
        Value::Array(blocks) => blocks.iter().filter_map(|block| block["text"].as_str()).collect::<Vec<_>>().join("\n"),
        content => content.as_str().unwrap_or_default().into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_a_stream_until_released_and_logs_what_is_new() {
        let provider = Provider::start();
        provider.on("two", vec![say("before"), Part::Hold("gate"), say("after")]);
        let mut stream = TcpStream::connect(provider.url.trim_start_matches("http://").trim_end_matches("/v1")).unwrap();
        let body = json!({"messages": [{"role": "user", "content": "one"}, {"role": "assistant", "content": "x"}, {"role": "user", "content": [{"type": "text", "text": "two"}]}]}).to_string();
        write!(stream, "POST /v1/chat/completions HTTP/1.1\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        assert!(provider.wait(5.0, |log| log.first().is_some_and(|request| request.sent.len() == 1)));
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(provider.log()[0].sent.len(), 1, "the gate is closed");
        assert_eq!(provider.log()[0].tail, "two");
        provider.release("gate");
        assert!(provider.wait(5.0, |log| log[0].ended.is_some_and(|(_, hung_up)| !hung_up)));
        provider.on("two", vec![Part::Hold("never")]);
        write!(stream, "POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        assert!(provider.wait_for("two", 5.0).is_some() && provider.wait(5.0, |log| log.len() == 2));
        drop(stream);
        assert!(provider.wait(5.0, |log| log[1].ended.is_some_and(|(_, hung_up)| hung_up)), "a hang-up is noticed");
    }

    fn connect(provider: &Provider) -> TcpStream {
        let address = provider.url.split('/').nth(2).unwrap();
        let stream = TcpStream::connect(address).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        stream.set_write_timeout(Some(Duration::from_secs(5))).unwrap();
        stream
    }

    #[test]
    fn the_marker_must_appear_only_in_authorization() {
        for (query, extra, expected) in [("", "", true), ("?key=kit-marker-14", "", false),
            ("", "Other: kit-marker-14\r\n", false), ("", "Authorization: other\r\n", false)] {
            let provider = Provider::start();
            let mut stream = connect(&provider);
            write!(stream, "POST /v1/chat/completions{query} HTTP/1.1\r\n{extra}Authorization: Bearer kit-marker-14\r\nContent-Length: 2\r\n\r\n{{}}").unwrap();
            assert!(provider.wait(2.0, |r| !r.is_empty()));
            assert_eq!(provider.log()[0].marker_header, expected);
        }
    }

    fn request(stream: &mut impl Write) {
        let body = r#"{"messages":[{"role":"user","content":"test"}]}"#;
        write!(stream, "POST /v1/chat/completions HTTP/1.1\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    }

    #[test]
    fn tls_verifies_the_issuer_and_both_loopback_names_before_http() {
        use openssl::ssl::SslConnector;
        let (server, ca) = Provider::start_tls();
        let wrong = ca.serve(true);
        let handshake = |service: &Provider, trust: bool, name: &str, version| {
            let mut client = SslConnector::builder(SslMethod::tls_client()).unwrap();
            if trust { client.set_ca_file(&ca.root_ca).unwrap(); }
            client.set_min_proto_version(Some(version)).unwrap();
            client.set_max_proto_version(Some(version)).unwrap();
            client.build().connect(name, connect(service))
        };
        assert!(handshake(&server, false, "localhost", SslVersion::TLS1_2).is_err());
        assert!(handshake(&wrong, true, "localhost", SslVersion::TLS1_3).is_err());
        assert!(handshake(&wrong, true, "127.0.0.1", SslVersion::TLS1_2).is_err());
        assert!(server.log().is_empty() && wrong.log().is_empty());
        for (host, version) in [("localhost", SslVersion::TLS1_2), ("127.0.0.1", SslVersion::TLS1_3)] {
            let mut stream = handshake(&server, true, host, version).unwrap();
            server.on("test", vec![say("secure"), Part::Cut]);
            request(&mut stream);
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            assert!(response.contains("secure"));
        }
        assert_eq!(server.with("test").len(), 2);
        let path = ca.dir.clone();
        drop(ca);
        assert!(!path.exists());
    }

    #[test]
    fn raw_parts_preserve_even_malformed_http_and_non_utf8_bytes() {
        let provider = Provider::start();
        let header = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";
        let body = b"2\r\n\0\xff\r\nbad";
        provider.on("test", vec![Part::Raw(header.to_vec()), Part::Raw(body.to_vec())]);
        let mut stream = connect(&provider);
        request(&mut stream);
        let mut bytes = vec![];
        stream.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, [header.as_slice(), body].concat());
    }

    #[test]
    fn header_blocks_decode_as_in_rfc_7541() {
        let hex = |text: &str| (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect::<Vec<_>>();
        for (bytes, expected) in [("f1e3c2e5f23a6ba0ab90f4ff", "www.example.com"), ("25a849e95bb8e8b4bf", "custom-value"),
            ("d07abe941054d444a8200595040b8166e082a62d1bff", "Mon, 21 Oct 2013 20:13:21 GMT"),
            ("9d29ad171863c78f0b97c8e9ae82ae43d3", "https://www.example.com")] {
            assert_eq!(huffman(&hex(bytes)).as_deref(), Some(expected));
        }
        assert!(huffman(&[0xff; 4]).is_none() && huffman(&[0x1f, 0xfe]).is_none());
        // C.2.2: a literal path. Then an entry that enters the table, and its two uses.
        let block = [hex("040c2f73616d706c652f70617468"), hex("400a637573746f6d2d6b65790d637573746f6d2d686561646572be7e0161")].concat();
        let pair = |k: &str, v: &str| (k.to_string(), v.to_string());
        assert_eq!(fields(&block), Some(vec![pair(":path", "/sample/path"), pair("custom-key", "custom-header"),
                                             pair("custom-key", "custom-header"), pair("custom-key", "a")]));
        for bad in ["04", "040c2f", "be", "ffffffffff", "00"] { assert!(fields(&hex(bad)).is_none(), "{bad}"); }
    }

    #[test]
    fn a_converse_script_answers_http1_with_the_exact_frames() {
        let provider = Provider::start();
        provider.on("test", vec![Part::Converse(b"\0frames\xff".to_vec())]);
        let mut stream = connect(&provider);
        request(&mut stream);
        let mut bytes = vec![];
        stream.read_to_end(&mut bytes).unwrap();
        let head = b"HTTP/1.1 200 OK\r\nContent-Type: application/vnd.amazon.eventstream\r\nContent-Length: 8\r\nConnection: close\r\n\r\n";
        assert_eq!(bytes, [head.as_slice(), b"\0frames\xff"].concat());
    }

    #[test]
    fn thinking_and_named_tools_share_the_cell_call_sequence() {
        let provider = Provider::start();
        let args = json!({"path": "two words", "value": [1, true]});
        provider.on("test", vec![Part::Think("consider".into()), Part::Tool("edit".into(), args.clone()), cell("x=1")]);
        let mut stream = connect(&provider);
        request(&mut stream);
        let lines = BufReader::new(stream).lines().map(Result::unwrap);
        let events: Vec<Value> = lines.take_while(|s| s != "data: [DONE]").filter_map(|s|
            s.strip_prefix("data: ").map(|v| serde_json::from_str(v).unwrap())).collect();
        let delta = |i: usize| &events[i]["choices"][0]["delta"];
        assert_eq!(delta(0)["reasoning_content"], "consider");
        assert!(delta(0)["content"].is_null());
        let call = &delta(1)["tool_calls"][0];
        assert_eq!(call["function"]["name"], "edit");
        assert_eq!(serde_json::from_str::<Value>(call["function"]["arguments"].as_str().unwrap()).unwrap(), args);
        assert_eq!(call["index"], 0);
        assert_eq!(delta(2)["tool_calls"][0]["index"], 1);
        assert_eq!(delta(2)["tool_calls"][0]["function"]["name"], "python_repl");
        assert_eq!(events[3]["choices"][0]["finish_reason"], "tool_calls");
    }

    #[test]
    fn done_precedes_the_final_chunk_and_client_close_or_release_ends_the_hold() {
        let provider = Provider::start();
        for (i, gate) in ["release", "close"].into_iter().enumerate() {
            provider.on("test", vec![say("hello"), Part::HoldAfterDone(gate)]);
            let mut stream = connect(&provider);
            request(&mut stream);
            let mut response = Vec::new();
            while !response.ends_with(b"data: [DONE]\n\n\r\n") {
                let mut byte = [0];
                stream.read_exact(&mut byte).unwrap();
                response.push(byte[0]);
            }
            assert!(provider.wait(5.0, |log| log[i].sent.len() == 2));
            stream.set_nonblocking(true).unwrap();
            assert_eq!(stream.peek(&mut [0]).unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
            stream.set_nonblocking(false).unwrap();
            assert!(provider.log()[i].ended.is_none());
            if gate == "release" {
                provider.release(gate);
                let mut end = [0; 5];
                stream.read_exact(&mut end).unwrap();
                assert_eq!(&end, b"0\r\n\r\n");
            }
            drop(stream);
            assert!(provider.wait(5.0, |log| log[i].ended.is_some_and(|(_, closed)| closed == (gate == "close"))));
        }
    }
}
