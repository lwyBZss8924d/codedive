#![cfg(all(target_os = "linux", feature = "codedive"))]

use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn cleanup_reaps_the_detached_worker_but_leaves_a_sibling_observer_alive() {
    let dir = nix::unistd::mkdtemp(&std::env::temp_dir().join("ownership-XXXXXX")).unwrap();
    let stub = dir.join("stub");
    std::fs::write(&stub, r#"#!/bin/sh
set -eu
d=$(dirname "$0")
setsid sleep 30 </dev/null >/dev/null 2>&1 &
echo "$!" > "$d/worker"
pwd > "$d/project"
while ! test -f "$d/continue"; do sleep 0.02; done
"#).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o700)).unwrap();
    let kit = Command::new(env!("CARGO_BIN_EXE_parity-kit")).args(["check", "4"])
        .env("CODEDIVE_BIN", &stub).env("CODEDIVE_KIT_SHELL", "0").stdout(Stdio::piped()).spawn().unwrap();
    let deadline = Instant::now() + Duration::from_secs(4);
    let project = loop {
        if let Ok(path) = std::fs::read_to_string(dir.join("project")) {
            if path.ends_with('\n') { break path.trim_end().to_owned(); }
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(10));
    };
    // Like a diagnostic process listing the trial directory, this is a sibling of the kit.
    let mut observer = Command::new("sh").args(["-c", "read line", "observer", &project])
        .stdin(Stdio::piped()).spawn().unwrap();
    std::fs::write(dir.join("continue"), "").unwrap();
    let output = kit.wait_with_output().unwrap();
    let observer_alive = observer.try_wait().unwrap().is_none();
    let _ = observer.kill();
    observer.wait().unwrap();
    let pid = std::fs::read_to_string(dir.join("worker")).unwrap();
    std::fs::remove_dir_all(dir).unwrap();
    assert!(output.status.success());
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["verdict"], "DIFFERS");
    assert!(observer_alive, "the observer must not receive a signal");
    assert!(!std::path::Path::new(&format!("/proc/{}", pid.trim())).exists());
}

#[test]
fn a_failed_first_start_gives_no_verdict() {
    let output = Command::new(env!("CARGO_BIN_EXE_parity-kit")).args(["check", "57"]).env("CODEDIVE_BIN", "/bin/true").output().unwrap();
    assert_eq!((output.status.code(), output.stdout.len()), (Some(2), 0));
    assert!(String::from_utf8_lossy(&output.stderr).ends_with(": the first start did not ask\n"));
}

#[test]
fn detached_writers_cannot_hold_print_or_shutdown_open() {
    let dir = nix::unistd::mkdtemp(&std::env::temp_dir().join("inherited-XXXXXX")).unwrap();
    let stub = dir.join("stub");
    std::fs::write(&stub, r#"#!/bin/sh
case "$1:$3" in
  -p:*) setsid sleep 78 </dev/null 2>/dev/null & ;;
  *:serve) touch "$2"; exit 0 ;;
  *:shutdown) setsid sleep 15 </dev/null >/dev/null & ;;
  *) exit 0 ;;
esac
echo "$!" > "$(dirname "$0")/pid"
"#).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o700)).unwrap();
    for row in ["57", "4"] {
        let start = Instant::now();
        let out = Command::new("timeout").args(["-k", "1", "6", env!("CARGO_BIN_EXE_parity-kit"), "check", row])
            .env("CODEDIVE_BIN", &stub).env("CODEDIVE_KIT_SHELL", "0").output().unwrap();
        assert!(out.status.success() && start.elapsed() < Duration::from_secs(5));
        let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(json["verdict"], "DIFFERS");
        assert!(json["observed"].as_str().unwrap().contains("inherited output"), "{json}");
        let pid = std::fs::read_to_string(dir.join("pid")).unwrap();
        assert!(!std::path::Path::new(&format!("/proc/{}", pid.trim())).exists());
        std::fs::remove_file(dir.join("pid")).unwrap();
    }
    std::fs::remove_dir_all(dir).unwrap();
}
