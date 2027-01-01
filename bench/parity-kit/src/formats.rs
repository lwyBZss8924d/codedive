//! Row 52. Use the advertised API, then inspect the actual follow-up on that route.
//! A local setup error, a fallback to chat completions or an empty log cannot pass.
use super::*;

pub(super) const APIS: [&str; 9] = [
    "openai-completions",
    "anthropic-messages",
    "openai-responses",
    "azure-openai-responses",
    "openai-codex-responses",
    "google-generative-ai",
    "google-vertex",
    "mistral-conversations",
    BEDROCK,
];

const CODE: &str = "print(5200 + 7)";
const BEDROCK: &str = "bedrock-converse-stream";
/// Prime Agent uses HTTP/2 for Bedrock unless this variable is set.
const HTTP1: &str = "AWS_BEDROCK_FORCE_HTTP1";

fn stream(events: Vec<Value>) -> Vec<Part> {
    let mut data = String::new();
    for item in events {
        if let Some(event) = item["type"].as_str() {
            data.push_str(&format!("event: {event}\n"));
        }
        data.push_str(&format!("data: {item}\n\n"));
    }
    vec![response("text/event-stream", data.as_bytes())]
}

fn response(kind: &str, data: &[u8]) -> Part {
    let headers = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        data.len()
    );
    Part::Raw([headers.as_bytes(), data].concat())
}

fn anthropic(tool: bool) -> Vec<Part> {
    let mut events = vec![json!({"type":"message_start","message":{"id":"msg52","role":"assistant","model":"fake-1",
        "type":"message","content":[],"usage":{"input_tokens":100,"output_tokens":0}}})];
    let mut block = |index, content: Value, delta: Value| {
        events.push(json!({"type":"content_block_start","index":index,"content_block":content}));
        events.push(json!({"type":"content_block_delta","index":index,"delta":delta}));
        events.push(json!({"type":"content_block_stop","index":index}));
    };
    block(0, json!({"type":"text","text":""}), json!({"type":"text_delta","text":if tool {"begin52"} else {"done52"}}));
    if tool {
        block(
            1,
            json!({"type":"thinking","thinking":"","signature":"signature52"}),
            json!({"type":"thinking_delta","thinking":"reason52"}),
        );
        block(
            2,
            json!({"type":"tool_use","name":"python_repl","id":"use52","input":{}}),
            json!({"type":"input_json_delta","partial_json":json!({"code":CODE}).to_string()}),
        );
    }
    events.push(json!({"type":"message_delta","delta":{"stop_reason":if tool {"tool_use"} else {"end_turn"}},
        "usage":{"output_tokens":10}}));
    events.push(json!({"type":"message_stop"}));
    stream(events)
}

fn responses(tool: bool) -> Vec<Part> {
    let text = if tool { "begin52" } else { "done52" };
    let mut items = vec![json!({"type":"message","id":"msg52","status":"completed","role":"assistant",
        "content":[{"type":"output_text","text":text,"annotations":[]}]})];
    if tool {
        items.push(json!({"type":"reasoning","id":"rs52","summary":[{"type":"summary_text","text":"reason52"}],"encrypted_content":"opaque52"}));
        items.push(
            json!({"type":"function_call","name":"python_repl","id":"fc52","call_id":"call52","status":"completed",
            "arguments":json!({"code":CODE}).to_string()}),
        );
    }
    let mut events =
        vec![json!({"type":"response.created","response":{"id":"resp52","status":"in_progress","output":[]}})];
    for (i, item) in items.iter().enumerate() {
        let mut start = item.clone();
        match i {
            0 => start["content"] = json!([]),
            1 => start["summary"] = json!([]),
            _ => start["arguments"] = json!(""),
        }
        events.push(json!({"type":"response.output_item.added","output_index":i,"item":start}));
        if i == 0 {
            events.push(json!({"type":"response.content_part.added","output_index":i,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}));
            events.push(json!({"type":"response.output_text.delta","output_index":i,"content_index":0,"delta":text}));
        }
        events.push(json!({"type":"response.output_item.done","output_index":i,"item":item}));
    }
    events.push(json!({"type":"response.completed","response":{"id":"resp52","status":"completed","output":items,
        "usage":{"input_tokens":100,"output_tokens":10,"total_tokens":110}}}));
    stream(events)
}

// AWS event stream frames carry separate prelude and message CRCs.
fn crc(bytes: &[u8]) -> [u8; 4] {
    let mut c = u32::MAX;
    for byte in bytes {
        c ^= u32::from(*byte);
        for _ in 0..8 {
            c = if c & 1 == 1 { (c >> 1) ^ 0xedb88320 } else { c >> 1 };
        }
    }
    (!c).to_be_bytes()
}

fn bedrock(tool: bool) -> Vec<Part> {
    let mut bytes = vec![];
    let mut event = |name: &str, data: Value| {
        let mut h = vec![];
        for (k, v) in [(":message-type", "event"), (":event-type", name), (":content-type", "application/json")] {
            h.push(k.len() as u8);
            h.extend(k.as_bytes());
            h.push(7);
            h.extend((v.len() as u16).to_be_bytes());
            h.extend(v.as_bytes());
        }
        let body = data.to_string();
        let mut frame = ((16 + h.len() + body.len()) as u32).to_be_bytes().to_vec();
        frame.extend((h.len() as u32).to_be_bytes());
        frame.extend(crc(&frame));
        frame.extend(h);
        frame.extend(body.as_bytes());
        frame.extend(crc(&frame));
        bytes.extend(frame);
    };
    event("messageStart", json!({"role":"assistant"}));
    event("contentBlockDelta", json!({"contentBlockIndex":0,"delta":{"text":if tool {"begin52"} else {"done52"}}}));
    event("contentBlockStop", json!({"contentBlockIndex":0}));
    if tool {
        event(
            "contentBlockDelta",
            json!({"contentBlockIndex":1,"delta":{"reasoningContent":{"text":"reason52","signature":"signature52"}}}),
        );
        event("contentBlockStop", json!({"contentBlockIndex":1}));
        event(
            "contentBlockStart",
            json!({"contentBlockIndex":2,"start":{"toolUse":{"toolUseId":"use52","name":"python_repl"}}}),
        );
        event(
            "contentBlockDelta",
            json!({"contentBlockIndex":2,"delta":{"toolUse":{"input":json!({"code":CODE}).to_string()}}}),
        );
        event("contentBlockStop", json!({"contentBlockIndex":2}));
    }
    event("messageStop", json!({"stopReason":if tool {"tool_use"} else {"end_turn"}}));
    event("metadata", json!({"usage":{"inputTokens":100,"outputTokens":10,"totalTokens":110}}));
    vec![Part::Converse(bytes)]
}

fn reply(api: &str, tool: bool) -> Vec<Part> {
    let text = if tool { "begin52" } else { "done52" };
    match api {
        "openai-completions" if tool => vec![Part::Think("reason52".into()), say(text), cell(CODE)],
        "openai-completions" => vec![say(text)],
        "anthropic-messages" => anthropic(tool),
        "google-generative-ai" | "google-vertex" => {
            let mut parts = vec![json!({"text":text})];
            if tool {
                parts.push(json!({"text":"reason52","thought":true}));
                parts.push(
                    json!({"functionCall":{"name":"python_repl","args":{"code":CODE}},"thoughtSignature":"c2lnNTI="}),
                );
            }
            stream(vec![
                json!({"candidates":[{"index":0,"content":{"role":"model","parts":parts},"finishReason":"STOP"}],
                "usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":10,"totalTokenCount":110}}),
            ])
        }
        "mistral-conversations" if tool => vec![Part::MistralThink("reason52".into()), say(text), cell(CODE)],
        "mistral-conversations" => vec![say(text)],
        BEDROCK => bedrock(tool),
        _ => responses(tool),
    }
}

/// Both requests go to the same route of the API, and the second one holds the first answer and the result of its call.
/// The Bedrock rules are the same over cleartext HTTP/2 and HTTP/1.1.
fn paired(api: &str, log: &[Request]) -> bool {
    let (suffix, field) = match api {
        "openai-completions" => ("/chat/completions", "messages"),
        "anthropic-messages" => ("/messages", "messages"),
        "google-generative-ai" | "google-vertex" => (":streamGenerateContent", "contents"),
        "mistral-conversations" => ("/chat/completions", "messages"),
        BEDROCK => ("/converse-stream", "messages"),
        _ => ("/responses", "input"),
    };
    matches!(log,[a,b] if a.route.ends_with(suffix) && b.route==a.route && b.transport==a.transport
        && a.body[field].to_string().contains("ask52") && b.body[field].to_string().contains("5207")
        && b.body[field].to_string().contains("begin52") && b.body[field].to_string().contains(CODE))
        && (api != BEDROCK || log.iter().all(|r| r.media[0] == "application/json" && !r.media[1].is_empty()))
}

pub(super) fn probe(api: &str) -> Result<Value, String> {
    let mut t = Trial::new("format", json!({"retry":{"enabled":false}}));
    let forced = std::env::var_os(HTTP1).filter(|_| api == BEDROCK);
    if api == BEDROCK {
        t.product.extra_env = vec![
            ("AWS_REGION", "us-east-1".into()),
            ("AWS_ACCESS_KEY_ID", "fixture52".into()),
            ("AWS_SECRET_ACCESS_KEY", "fixture52".into()),
            ("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", t.provider.url.clone().into()),
        ];
        if let Some(value) = &forced { t.product.extra_env.push((HTTP1, value.clone())); }
    }
    config(&t.product, "models.json", |m| {
        m["providers"]["parity"]["api"] = json!(api);
        if api == "openai-codex-responses" {
            // Offline fixture only. The decoder requires an account field even for a local endpoint.
            let data = json!({"https://api.openai.com/auth":{"chatgpt_account_id":"local52"}});
            let payload = openssl::base64::encode_block(data.to_string().as_bytes());
            m["providers"]["parity"]["apiKey"] = json!(format!("fixture.{}.fixture", payload.trim_end_matches('=')));
        }
        if matches!(api, "mistral-conversations" | "anthropic-messages") {
            m["providers"]["parity"]["baseUrl"] = json!(t.provider.url.trim_end_matches("/v1"));
        }
        m["providers"]["parity"]["models"][0]["reasoning"] = json!(true);
    })?;
    t.provider.on("", reply(api, true));
    t.provider.on("", reply(api, false));
    let out = t.product.print("ask52", &["--thinking", "high"], None)?;
    let log = t.provider.log();
    let wire = paired(api, &log) && (forced.is_none() || log.iter().all(|r| r.transport == "http/1.1"));
    let mut turn = false;
    for file in t.product.session_files() {
        turn |= journal(&io(fs::read(file))?)?.iter().any(|r| {
            let m = &r["message"];
            m["role"] == "assistant"
                && m["api"] == api
                && m["usage"]["input"] == 100
                && m["usage"]["output"] == 10
                && m["content"].as_array().is_some_and(|blocks| {
                    blocks.iter().any(|b| b["type"] == "thinking" && b["thinking"] == "reason52")
                        && blocks.iter().any(|b| b["name"] == "python_repl" && b["arguments"] == json!({"code":CODE}))
                })
        });
    }
    let pass = wire && turn && out.status.success() && String::from_utf8_lossy(&out.stdout).contains("done52");
    Ok(
        json!({"api":api,"pass":pass,"paired":wire,"turn":turn,"exit":out.status.code(),"requests":log.len(),"transport":log.iter().map(|r| r.transport).collect::<Vec<_>>(),
            "route":log.first().map(|r| &r.route),"media":log.first().map(|r| &r.media)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::frame;
    use std::io::{Read, Write};

    fn post(server: &Provider, h2: bool, method: &str, path: &str, media: [&str; 2], body: Value) {
        let mut stream = std::net::TcpStream::connect(server.url.split('/').nth(2).unwrap()).unwrap();
        let body = body.to_string();
        if h2 {
            let mut block = vec![];
            for (name, value) in [(":method", method), (":path", path), ("content-type", media[0]), ("accept", media[1])] {
                if value.is_empty() { continue; }
                block.push(0);
                for text in [name, value] {
                    block.push(text.len() as u8);
                    block.extend(text.as_bytes());
                }
            }
            stream.write_all(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n").unwrap();
            for (name, flags, id, payload) in [(4, 0, 0, &[][..]), (1, 4, 1, &block), (0, 1, 1, body.as_bytes())] {
                frame(&mut stream, name, flags, id, payload).unwrap();
            }
        } else {
            write!(stream, "{method} {path} HTTP/1.1\r\n").unwrap();
            for (name, value) in ["Content-Type", "Accept"].iter().zip(media).filter(|(_, value)| !value.is_empty()) {
                write!(stream, "{name}: {value}\r\n").unwrap();
            }
            write!(stream, "Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
        let _ = stream.read_to_end(&mut vec![]);
    }

    #[test]
    fn a_wrong_bedrock_follow_up_fails_on_both_transports() {
        let (path, media) = ("/model/fake-1/converse-stream", ["application/json"; 2]);
        for h2 in [false, true] {
            let check = |method: &str, second: &str, changed: [&str; 2], result: &str| {
                let server = Provider::start();
                for _ in 0..2 { server.on("", vec![Part::Converse(vec![0])]); }
                post(&server, h2, "POST", path, media, json!({"messages":["ask52"]}));
                post(&server, h2, method, second, changed, json!({"messages":["ask52", "begin52", CODE, result]}));
                let log = server.log();
                assert!(log.iter().all(|r| r.transport == if h2 { "h2" } else { "http/1.1" }));
                paired(BEDROCK, &log)
            };
            assert!(check("POST", path, media, "5207"));
            assert!(!check("POST", "/model/fake-1/converse", media, "5207"));
            assert!(!check("PUT", path, media, "5207"));
            assert!(!check("POST", path, media, "other"));
            for bad in [["", media[1]], [media[0], ""], ["text/plain", media[1]]] {
                assert!(!check("POST", path, bad, "5207"), "{bad:?}");
            }
        }
    }

    #[test]
    fn nine_distinct_families_and_two_valid_event_checksums() {
        assert_eq!(APIS.iter().collect::<std::collections::HashSet<_>>().len(), 9);
        assert_eq!(crc(b"123456789"), 0xcbf43926u32.to_be_bytes());
        let frames = bedrock(true);
        let Part::Converse(bytes) = &frames[0] else { panic!("missing frames") };
        let mut data = bytes.as_slice();
        let mut n = 0;
        while !data.is_empty() {
            let len = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
            assert_eq!(crc(&data[..8]), data[8..12]);
            assert_eq!(crc(&data[..len - 4]), data[len - 4..len]);
            data = &data[len..];
            n += 1;
        }
        assert_eq!(n, 10);
    }
}
