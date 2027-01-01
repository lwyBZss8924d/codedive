//! Drives a coding agent from the outside: a terminal, a scripted model provider, files and processes.
//! Usage: parity-kit check [ROW...] | parity-kit measure REPEATS [SESSIONS_PER_CLIENT]
mod checks;
mod common;
#[cfg(feature = "codedive")]
mod direct;
mod measure;
#[cfg_attr(feature = "codedive", path = "codedive.rs")]
mod prime;
mod provider;
mod term;

fn main() {
    fn usage() -> ! {
        eprintln!("usage: parity-kit check [ROW...] | parity-kit measure REPEATS [SESSIONS_PER_CLIENT]");
        std::process::exit(2);
    }
    #[cfg(target_os = "linux")]
    nix::sys::prctl::set_child_subreaper(true).expect("adopt detached trial processes");
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    match arguments.first().map(String::as_str) {
        Some("check") => {
            let rows: Vec<u32> = arguments[1..].iter().map(|row| row.parse().unwrap_or_else(|_| usage())).collect();
            checks::run(&rows);
        }
        #[cfg(feature = "codedive")]
        Some("direct") => direct::run(&arguments[1..]),
        Some("measure") if arguments.len() > 1 => {
            let number = |at: usize| arguments.get(at).map(|word| word.parse().unwrap_or_else(|_| usage()));
            measure::run(number(1).unwrap_or(1), number(2).unwrap_or(25));
        }
        _ => usage(),
    }
}
