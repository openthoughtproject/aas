#![forbid(unsafe_code)]
use std::io::Write;
use std::process::ExitCode;

fn main() -> ExitCode {
    // args_os: a non-UTF-8 argument anywhere is refused as usage, never a panic and never passed on.
    let args: Result<Vec<String>, _> = std::env::args_os()
        .skip(1)
        .map(|a| a.into_string())
        .collect();
    let Ok(args) = args else {
        let outcome = sandbox_helper::usage("an argument is not valid UTF-8");
        let _ = std::io::stderr().write_all(outcome.stderr.as_bytes());
        return ExitCode::from(2);
    };
    // A launch that succeeds never returns: the confined program replaces the helper.
    let outcome =
        sandbox_helper::run(&args, sandbox_helper::sys::probe).unwrap_or_else(
            |action| match *action {
                sandbox_helper::Action::Launch(spec) => sandbox_helper::sys::launch(&spec),
                sandbox_helper::Action::Reap(spec) => sandbox_helper::sys::reap(&spec),
            },
        );
    // A closed pipe must not panic the helper; the exit code still reports the outcome.
    let _ = std::io::stdout().write_all(outcome.stdout.as_bytes());
    let _ = std::io::stderr().write_all(outcome.stderr.as_bytes());
    ExitCode::from(u8::try_from(outcome.code).unwrap_or(1))
}
