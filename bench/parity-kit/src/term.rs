//! A program on a 120x36 pseudo-terminal, and the screen that it painted.
use nix::fcntl::{fcntl, FcntlArg, FdFlag};
use nix::pty::{openpty, Winsize};
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitStatus};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const FRAME_BEGIN: &[u8] = b"\x1b[?2026h";
const FRAME_END: &[u8] = b"\x1b[?2026l";
/// The keyboard query, and the answer that a kitty-style terminal gives.
const KEYBOARD_QUERY: &[u8] = b"\x1b[?u";
const KEYBOARD_ANSWER: &[u8] = b"\x1b[?7u\x1b[?62;c";

struct Screen {
    parser: vt100::Parser,
    /// The end of the stream, to find a sequence that two reads split.
    tail: Vec<u8>,
    in_frame: bool,
    answered: bool,
    closed: bool,
}

impl Screen {
    fn contents(&self) -> String {
        let text = self.parser.screen().contents();
        #[cfg(feature = "codedive")]
        let text = crate::prime::frame(text);
        text
    }
}

pub struct Term {
    pub child: Child,
    pub started: Instant,
    input: File,
    shared: Arc<(Mutex<Screen>, Condvar)>,
}

impl Term {
    pub fn spawn(mut command: Command) -> Result<Self, String> {
        let size = Winsize { ws_row: 36, ws_col: 120, ws_xpixel: 0, ws_ypixel: 0 };
        let pty = openpty(Some(&size), None).expect("open a pseudo-terminal");
        // Otherwise the program and everything it leaves behind would hold the terminal open.
        for end in [&pty.master, &pty.slave] {
            fcntl(end.as_raw_fd(), FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC)).expect("close the terminal on exec");
        }
        let stdio = |slave: &OwnedFd| slave.try_clone().expect("clone the terminal");
        command.stdin(stdio(&pty.slave)).stdout(stdio(&pty.slave)).stderr(stdio(&pty.slave));
        // SAFETY: setsid is async-signal-safe.
        unsafe { command.pre_exec(|| nix::unistd::setsid().map(drop).map_err(Into::into)) };
        let started = Instant::now();
        let child = command.spawn().map_err(|e| e.to_string())?;
        // The command holds the other copies of the terminal; the reader sees the end only once all are closed.
        drop(command);
        drop(pty.slave);
        let input = File::from(pty.master);
        let mut output = input.try_clone().expect("clone the terminal");
        let mut answers = input.try_clone().expect("clone the terminal");
        let screen = Screen { parser: vt100::Parser::new(36, 120, 0), tail: vec![], in_frame: false, answered: false, closed: false };
        let shared = Arc::new((Mutex::new(screen), Condvar::new()));
        let painter = Arc::clone(&shared);
        std::thread::spawn(move || {
            let mut buffer = [0; 65536];
            loop {
                let read = output.read(&mut buffer).unwrap_or(0);
                let mut screen = painter.0.lock().unwrap();
                if read == 0 {
                    screen.closed = true;
                } else {
                    let chunk = &buffer[..read];
                    screen.parser.process(chunk);
                    screen.tail.extend_from_slice(chunk);
                    match (last(&screen.tail, FRAME_BEGIN), last(&screen.tail, FRAME_END)) {
                        (Some(begin), end) if end.is_none_or(|end| begin > end) => screen.in_frame = true,
                        (_, Some(_)) => screen.in_frame = false,
                        _ => {}
                    }
                    if !screen.answered && last(&screen.tail, KEYBOARD_QUERY).is_some() {
                        screen.answered = true;
                        let _ = answers.write_all(KEYBOARD_ANSWER);
                    }
                    let keep = screen.tail.len().saturating_sub(FRAME_BEGIN.len() - 1);
                    screen.tail.drain(..keep);
                }
                painter.1.notify_all();
                if read == 0 {
                    return;
                }
            }
        });
        Ok(Self { child, started, input, shared })
    }

    pub fn send(&mut self, keys: &[u8]) {
        let _ = self.input.write_all(keys);
    }

    pub fn text(&self) -> String {
        self.shared.0.lock().unwrap().contents()
    }

    /// Wait for a completed frame that `accept` accepts. The error holds the last screen.
    pub fn wait(&self, seconds: f64, accept: impl Fn(&str) -> bool) -> Result<Instant, String> {
        let deadline = Instant::now() + Duration::from_secs_f64(seconds);
        let mut screen = self.shared.0.lock().unwrap();
        loop {
            let text = screen.contents();
            if !screen.in_frame && accept(&text) {
                return Ok(Instant::now());
            }
            if !screen.in_frame && crate::prime::interrupted(&text) {
                return Err(format!("model turn interrupted on screen:\n{text}"));
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() || screen.closed {
                return Err(format!("{} after {seconds} s; screen:\n{text}", if screen.closed { "terminal closed" } else { "not seen" }));
            }
            screen = self.shared.1.wait_timeout(screen, left).unwrap().0;
        }
    }

    pub fn see(&self, seconds: f64, needle: &str) -> Result<Instant, String> {
        self.wait(seconds, |text| text.contains(needle)).map_err(|error| format!("{needle:?} {error}"))
    }

    pub fn exit(&mut self, seconds: f64) -> Option<ExitStatus> {
        let deadline = Instant::now() + Duration::from_secs_f64(seconds);
        loop {
            if let Ok(Some(status)) = self.child.try_wait() {
                return Some(status);
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Term {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            self.exit(0.15);
        }
    }
}

fn last(bytes: &[u8], needle: &[u8]) -> Option<usize> {
    bytes.windows(needle.len()).rposition(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_half_painted_frame_is_not_on_screen() {
        let mut command = Command::new("sh");
        command.args(["-c", "printf '\\033[?2026hhello'; sleep 0.5; printf ' world\\033[?2026l'; read line; echo got $line"]);
        let mut term = Term::spawn(command).unwrap();
        assert!(term.see(0.3, "hello").is_err());
        term.see(5.0, "hello world").unwrap();
        term.send(b"keys\r");
        term.see(5.0, "got keys").unwrap();
        assert!(term.exit(5.0).is_some());
        assert!(term.see(5.0, "never").unwrap_err().contains("terminal closed"));
    }
}
