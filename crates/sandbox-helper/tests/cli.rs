//! The built binary as a separate process, the way the Sentinel will launch it.
use std::process::Command;

fn helper(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_sandbox-helper"))
        .args(args)
        .output()
        .expect("the helper runs")
}

#[test]
fn version_exits_zero() {
    let out = helper(&["--version"]);
    assert_eq!(out.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&out.stdout).starts_with("sandbox-helper "));
}

#[test]
fn unknown_arguments_exit_two() {
    let out = helper(&["--launch"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("usage.invalid_argument"));
}

#[cfg(unix)]
#[test]
fn non_utf8_argument_is_refused_not_a_panic() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    let out = Command::new(env!("CARGO_BIN_EXE_sandbox-helper"))
        .arg(OsString::from_vec(vec![0xff, 0xfe]))
        .output()
        .expect("the helper runs");
    assert_eq!(out.status.code(), Some(2));
    assert!(!String::from_utf8_lossy(&out.stderr).contains("panicked"));
}

#[cfg(unix)]
#[test]
fn non_utf8_argument_after_the_program_is_refused_not_passed_on() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    let out = Command::new(env!("CARGO_BIN_EXE_sandbox-helper"))
        .args(["launch", "--", "/bin/echo"])
        .arg(OsString::from_vec(vec![0xff]))
        .output()
        .expect("the helper runs");
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("not valid UTF-8"));
}

#[test]
fn probe_reports_this_machine_and_its_verdict() {
    let out = helper(&["probe"]);
    let text = String::from_utf8_lossy(&out.stdout);
    let platform = if cfg!(target_os = "linux") {
        "platform=linux\n"
    } else {
        "platform=macos\n"
    };
    assert!(text.starts_with(platform), "{text}");
    let usable = text.contains("usable=true\n");
    assert_eq!(out.status.code(), Some(if usable { 0 } else { 5 }));
}

#[test]
fn a_refused_launch_never_runs_the_program() {
    // An option for the other platform is refused before anything is confined or started.
    let flag = if cfg!(target_os = "linux") {
        ["--seatbelt-profile", "(version 1)"]
    } else {
        ["--path", "read:/usr"]
    };
    let out = helper(&["launch", flag[0], flag[1], "--", "/bin/echo", "ran"]);
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty());
    assert!(String::from_utf8_lossy(&out.stderr).contains("usage.invalid_argument"));
}
