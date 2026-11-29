//! The AAS sandbox helper (decision log §22; ADR 0007). Every process started for an agent goes through
//! it. It scrubs what a process inherits (descriptors, environment, resource limits), then confines it:
//! on Linux with Landlock for the filesystem and signals and seccomp for network and dangerous system
//! calls; on macOS by handing a Seatbelt profile to `sandbox-exec`. It never runs a program unconfined.
//!
//! This module is the pure part: argument parsing, the access classes and the probe report. The seccomp
//! program is built in `seccomp`; the system calls live in `sys`, which the escape suite exercises end
//! to end.

// Unsafe code lives in `sys` alone, and every unsafe block there says why it is sound (ASVS V1.4.1, V1.4.3).
#![deny(unsafe_code)]
#![deny(clippy::undocumented_unsafe_blocks)]

pub mod seccomp;
#[cfg(unix)]
pub mod sys;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Exit codes shared with `@aas/core` (`EXIT_CODES`, docs/specs/errors.md).
pub const EXIT_OK: i32 = 0;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_UNAVAILABLE: i32 = 5;

/// The lowest Landlock ABI the helper accepts: 6 adds signal and abstract-socket scoping (Linux 6.12).
/// Below it the probe reports the sandbox unavailable and AAS runs propose-only (§22); it never
/// confines with less than this.
pub const MIN_LANDLOCK_ABI: u32 = 6;

/// What a path may be used for. Each class maps to a fixed set of Landlock rights in `sys`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// Read and execute files, list directories, beneath the path.
    Read,
    /// Everything `Read` allows, plus create, change, rename and remove, beneath the path.
    Write,
    /// List the directory only. Used for a directory that holds a protected entry: its other entries
    /// get their own rules, and the protected entry gets none.
    List,
    /// List the directory and create new files and directories in it, but never remove, rename into
    /// or link anything there (so a protected entry beside them cannot be replaced).
    ListCreate,
    /// Read, write and ioctl a device file such as `/dev/null`.
    Device,
}

impl Access {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "read" => Some(Self::Read),
            "write" => Some(Self::Write),
            "list" => Some(Self::List),
            "list-create" => Some(Self::ListCreate),
            "device" => Some(Self::Device),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    /// Open descriptors (RLIMIT_NOFILE).
    Files(u64),
    /// CPU seconds (RLIMIT_CPU).
    Cpu(u64),
    /// The largest file the process may write, in bytes (RLIMIT_FSIZE).
    FileSize(u64),
    /// Address space in bytes (RLIMIT_AS). Linux only: macOS does not enforce it.
    Memory(u64),
    /// Processes of this user (RLIMIT_NPROC): the caller sets it to the current count plus an allowance,
    /// which stops a fork bomb inside the sandbox without touching the human's own limits.
    Processes(u64),
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct LaunchSpec {
    pub paths: Vec<(Access, String)>,
    /// The whole environment of the confined process: nothing is inherited.
    pub env: Vec<(String, String)>,
    pub cwd: Option<String>,
    /// Descriptors kept besides 0, 1 and 2, such as the gateway connection. Everything else is closed.
    pub keep_fds: Vec<i32>,
    pub limits: Vec<Limit>,
    /// macOS only: the Seatbelt profile, built and tested by `@aas/sandbox`.
    pub seatbelt_profile: Option<String>,
    /// Linux only: the one loopback port the agent may connect to, through the connection supervisor.
    pub allow_connect: Option<u16>,
    /// Absolute path of the program, then its arguments. No PATH lookup.
    pub program: String,
    pub args: Vec<String>,
}

/// `reap`, macOS only: every process confined by one sandbox, found by the private temporary folder that only
/// that sandbox may read, killed (or only counted). Seatbelt cannot be left, so a process that left its process
/// group or session is still found; Linux needs none of this, as the keeper reaps every descendant.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ReapSpec {
    pub tmp: String,
    pub count_only: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Version,
    Probe,
    Launch(LaunchSpec),
    Reap(ReapSpec),
}

/// What `run` hands back for the system to do: confine and start a program, or reap a sandbox.
#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Launch(LaunchSpec),
    Reap(ReapSpec),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Outcome {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub fn usage(reason: &str) -> Outcome {
    failure(EXIT_USAGE, reason, "usage.invalid_argument")
}

pub fn failure(code: i32, reason: &str, reason_code: &str) -> Outcome {
    Outcome {
        code,
        stdout: String::new(),
        stderr: format!("sandbox-helper: {reason} ({reason_code})\n"),
    }
}

fn absolute(path: &str) -> Result<String, String> {
    let canonical = path == "/"
        || (path.starts_with('/')
            && !path.contains('\0')
            && path[1..]
                .split('/')
                .all(|s| !(s.is_empty() || s == "." || s == "..")));
    if canonical {
        Ok(path.to_string())
    } else {
        Err(format!("not a canonical absolute path: {path}"))
    }
}

fn number(text: &str) -> Result<u64, String> {
    let digits = !text.is_empty()
        && text.bytes().all(|b| b.is_ascii_digit())
        && (text == "0" || !text.starts_with('0'));
    digits
        .then(|| text.parse::<u64>().ok())
        .flatten()
        .ok_or_else(|| format!("not a number: {text}"))
}

/// `127.0.0.1:<port>`, port 1 to 65535: the relay's address, and the only one the supervisor allows.
fn loopback_port(text: &str) -> Result<u16, String> {
    text.strip_prefix("127.0.0.1:")
        .and_then(|p| number(p).ok())
        .and_then(|n| u16::try_from(n).ok())
        .filter(|p| *p != 0)
        .ok_or_else(|| format!("not 127.0.0.1:<port>: {text}"))
}

fn limit(text: &str) -> Result<Limit, String> {
    let (name, value) = text
        .split_once('=')
        .ok_or_else(|| format!("not a limit: {text}"))?;
    let n = number(value)?;
    match name {
        "files" => Ok(Limit::Files(n)),
        "cpu" => Ok(Limit::Cpu(n)),
        "file-size" => Ok(Limit::FileSize(n)),
        "memory" => Ok(Limit::Memory(n)),
        "processes" => Ok(Limit::Processes(n)),
        _ => Err(format!("unknown limit: {name}")),
    }
}

fn env_entry(text: &str) -> Result<(String, String), String> {
    match text.split_once('=') {
        Some((k, v)) if !k.is_empty() && !k.contains('\0') && !v.contains('\0') => {
            Ok((k.to_string(), v.to_string()))
        }
        _ => Err(format!("not an environment entry: {text}")),
    }
}

/// Parses `launch` options up to `--`, then the program and its arguments.
fn parse_launch(args: &[String]) -> Result<LaunchSpec, String> {
    let mut spec = LaunchSpec::default();
    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        if flag == "--" {
            let program = args.get(i + 1).ok_or("missing program")?;
            spec.program = absolute(program)?;
            spec.args = args[i + 2..].to_vec();
            return Ok(spec);
        }
        let value = args
            .get(i + 1)
            .ok_or_else(|| format!("{flag} needs a value"))?;
        match flag {
            "--path" => {
                let (class, path) = value
                    .split_once(':')
                    .ok_or_else(|| format!("not a path rule: {value}"))?;
                let access =
                    Access::parse(class).ok_or_else(|| format!("unknown access class: {class}"))?;
                spec.paths.push((access, absolute(path)?));
            }
            "--env" => spec.env.push(env_entry(value)?),
            "--cwd" if spec.cwd.is_some() => return Err("--cwd given twice".to_string()),
            "--cwd" => spec.cwd = Some(absolute(value)?),
            "--keep-fd" => {
                let n = number(value)?;
                let fd = i32::try_from(n).map_err(|_| format!("descriptor out of range: {n}"))?;
                if fd < 3 {
                    return Err(format!("descriptors 0, 1 and 2 are always kept: {fd}"));
                }
                spec.keep_fds.push(fd);
            }
            "--limit" => spec.limits.push(limit(value)?),
            "--seatbelt-profile" if spec.seatbelt_profile.is_some() => {
                return Err("--seatbelt-profile given twice".to_string());
            }
            "--seatbelt-profile" => spec.seatbelt_profile = Some(value.clone()),
            "--allow-connect" if spec.allow_connect.is_some() => {
                return Err("--allow-connect given twice".to_string());
            }
            "--allow-connect" => spec.allow_connect = Some(loopback_port(value)?),
            _ => return Err(format!("unknown option: {flag}")),
        }
        i += 2;
    }
    Err("missing -- before the program".to_string())
}

/// Parses `reap` options: the sandbox's temporary folder once, and `--count` at most once.
fn parse_reap(args: &[String]) -> Result<ReapSpec, String> {
    let mut spec = ReapSpec::default();
    let mut tmp = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--count" if spec.count_only => return Err("--count given twice".to_string()),
            "--count" => {
                spec.count_only = true;
                i += 1;
            }
            "--tmp" if tmp.is_some() => return Err("--tmp given twice".to_string()),
            "--tmp" => {
                let value = args.get(i + 1).ok_or("--tmp needs a value")?;
                tmp = Some(absolute(value)?);
                i += 2;
            }
            flag => return Err(format!("unknown option: {flag}")),
        }
    }
    spec.tmp = tmp.ok_or("missing --tmp")?;
    Ok(spec)
}

/// Parses the helper's arguments (without the program name). Unknown input is refused.
pub fn parse(args: &[String]) -> Result<Command, String> {
    match args {
        [] => Err("missing command".to_string()),
        [flag] if flag == "--version" => Ok(Command::Version),
        [cmd] if cmd == "probe" => Ok(Command::Probe),
        [cmd, rest @ ..] if cmd == "launch" => parse_launch(rest).map(Command::Launch),
        [cmd, rest @ ..] if cmd == "reap" => parse_reap(rest).map(Command::Reap),
        _ => Err("unknown arguments".to_string()),
    }
}

/// The probe's report, one `key=value` per line so the TypeScript side never has to guess.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Probe {
    pub platform: &'static str,
    pub landlock_abi: Option<u32>,
    pub seccomp: bool,
    pub seatbelt: bool,
}

impl Probe {
    /// True only if every mechanism this platform's confinement needs is present at the required level.
    pub fn usable(&self) -> bool {
        match self.platform {
            "linux" => self.seccomp && self.landlock_abi.is_some_and(|abi| abi >= MIN_LANDLOCK_ABI),
            "macos" => self.seatbelt,
            _ => false,
        }
    }

    pub fn report(&self) -> String {
        let abi = self
            .landlock_abi
            .map_or_else(|| "none".to_string(), |a| a.to_string());
        format!(
            "platform={}\nlandlock_abi={abi}\nlandlock_min_abi={MIN_LANDLOCK_ABI}\nseccomp={}\nseatbelt={}\nusable={}\n",
            self.platform,
            self.seccomp,
            self.seatbelt,
            self.usable()
        )
    }
}

/// Runs everything that does not touch other processes: version, usage errors, and the probe report. A
/// valid launch or reap is handed back to the caller.
pub fn run(args: &[String], probe: impl FnOnce() -> Probe) -> Result<Outcome, Box<Action>> {
    match parse(args) {
        Ok(Command::Version) => Ok(Outcome {
            code: EXIT_OK,
            stdout: format!("sandbox-helper {VERSION}\n"),
            stderr: String::new(),
        }),
        Ok(Command::Probe) => {
            let p = probe();
            Ok(Outcome {
                code: if p.usable() {
                    EXIT_OK
                } else {
                    EXIT_UNAVAILABLE
                },
                stdout: p.report(),
                stderr: String::new(),
            })
        }
        Ok(Command::Launch(spec)) => Err(Box::new(Action::Launch(spec))),
        Ok(Command::Reap(spec)) => Err(Box::new(Action::Reap(spec))),
        Err(reason) => Ok(usage(&reason)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_string()).collect()
    }

    fn none() -> Probe {
        Probe {
            platform: "linux",
            landlock_abi: None,
            seccomp: false,
            seatbelt: false,
        }
    }

    #[test]
    fn prints_its_version() {
        let out = run(&args(&["--version"]), none).unwrap();
        assert_eq!(
            out,
            Outcome {
                code: EXIT_OK,
                stdout: format!("sandbox-helper {VERSION}\n"),
                stderr: String::new()
            }
        );
    }

    #[test]
    fn refuses_no_arguments_and_unknown_arguments() {
        let cases: [(&[&str], &str); 4] = [
            (&[], "missing command"),
            (&["--launch"], "unknown arguments"),
            (&["--version", "x"], "unknown arguments"),
            (&["probe", "x"], "unknown arguments"),
        ];
        for (list, reason) in cases {
            let out = run(&args(list), none).unwrap();
            assert_eq!(out.code, EXIT_USAGE);
            assert_eq!(
                out.stderr,
                format!("sandbox-helper: {reason} (usage.invalid_argument)\n")
            );
            assert!(out.stdout.is_empty());
        }
    }

    #[test]
    fn parses_a_full_launch() {
        let cmd = parse(&args(&[
            "launch",
            "--path",
            "read:/usr",
            "--path",
            "write:/p/src",
            "--path",
            "list:/p",
            "--path",
            "list-create:/p/a",
            "--path",
            "device:/dev/null",
            "--path",
            "read:/",
            "--env",
            "PATH=/usr/bin",
            "--env",
            "EMPTY=",
            "--cwd",
            "/p",
            "--keep-fd",
            "3",
            "--limit",
            "files=64",
            "--limit",
            "cpu=10",
            "--limit",
            "file-size=1000",
            "--limit",
            "memory=0",
            "--seatbelt-profile",
            "(version 1)",
            "--allow-connect",
            "127.0.0.1:47811",
            "--",
            "/bin/sh",
            "-c",
            "echo hi",
        ]))
        .unwrap();
        assert_eq!(
            cmd,
            Command::Launch(LaunchSpec {
                paths: vec![
                    (Access::Read, "/usr".into()),
                    (Access::Write, "/p/src".into()),
                    (Access::List, "/p".into()),
                    (Access::ListCreate, "/p/a".into()),
                    (Access::Device, "/dev/null".into()),
                    (Access::Read, "/".into()),
                ],
                env: vec![
                    ("PATH".into(), "/usr/bin".into()),
                    ("EMPTY".into(), String::new())
                ],
                cwd: Some("/p".into()),
                keep_fds: vec![3],
                limits: vec![
                    Limit::Files(64),
                    Limit::Cpu(10),
                    Limit::FileSize(1000),
                    Limit::Memory(0)
                ],
                seatbelt_profile: Some("(version 1)".into()),
                allow_connect: Some(47811),
                program: "/bin/sh".into(),
                args: vec!["-c".into(), "echo hi".into()],
            })
        );
    }

    #[test]
    fn refuses_every_malformed_launch() {
        let cases: &[(&[&str], &str)] = &[
            (&["launch"], "missing -- before the program"),
            (
                &["launch", "--allow-connect", "10.0.0.1:80", "--", "/x"],
                "not 127.0.0.1:<port>: 10.0.0.1:80",
            ),
            (
                &["launch", "--allow-connect", "127.0.0.1:0", "--", "/x"],
                "not 127.0.0.1:<port>: 127.0.0.1:0",
            ),
            (
                &["launch", "--allow-connect", "127.0.0.1:65536", "--", "/x"],
                "not 127.0.0.1:<port>: 127.0.0.1:65536",
            ),
            (
                &["launch", "--allow-connect", "127.0.0.1:x", "--", "/x"],
                "not 127.0.0.1:<port>: 127.0.0.1:x",
            ),
            (
                &[
                    "launch",
                    "--allow-connect",
                    "127.0.0.1:1",
                    "--allow-connect",
                    "127.0.0.1:2",
                    "--",
                    "/x",
                ],
                "--allow-connect given twice",
            ),
            (&["launch", "--"], "missing program"),
            (&["launch", "--", "sh"], "not a canonical absolute path: sh"),
            (&["launch", "--path"], "--path needs a value"),
            (
                &["launch", "--path", "read/usr", "--", "/x"],
                "not a path rule: read/usr",
            ),
            (
                &["launch", "--path", "all:/usr", "--", "/x"],
                "unknown access class: all",
            ),
            (
                &["launch", "--path", "read:/usr/", "--", "/x"],
                "not a canonical absolute path: /usr/",
            ),
            (
                &["launch", "--path", "read:/a/../b", "--", "/x"],
                "not a canonical absolute path: /a/../b",
            ),
            (
                &["launch", "--path", "read:/a//b", "--", "/x"],
                "not a canonical absolute path: /a//b",
            ),
            (
                &["launch", "--path", "read:/a/./b", "--", "/x"],
                "not a canonical absolute path: /a/./b",
            ),
            (
                &["launch", "--path", "read:a", "--", "/x"],
                "not a canonical absolute path: a",
            ),
            (
                &["launch", "--path", "read:", "--", "/x"],
                "not a canonical absolute path: ",
            ),
            (
                &["launch", "--path", "read:/a\0b", "--", "/x"],
                "not a canonical absolute path: /a\0b",
            ),
            (
                &["launch", "--env", "NOEQUALS", "--", "/x"],
                "not an environment entry: NOEQUALS",
            ),
            (
                &["launch", "--env", "=v", "--", "/x"],
                "not an environment entry: =v",
            ),
            (
                &["launch", "--env", "K\0=v", "--", "/x"],
                "not an environment entry: K\0=v",
            ),
            (
                &["launch", "--env", "K=v\0", "--", "/x"],
                "not an environment entry: K=v\0",
            ),
            (
                &["launch", "--cwd", "/a", "--cwd", "/b", "--", "/x"],
                "--cwd given twice",
            ),
            (
                &["launch", "--keep-fd", "2", "--", "/x"],
                "descriptors 0, 1 and 2 are always kept: 2",
            ),
            (
                &["launch", "--keep-fd", "0", "--", "/x"],
                "descriptors 0, 1 and 2 are always kept: 0",
            ),
            (
                &["launch", "--keep-fd", "4294967296", "--", "/x"],
                "descriptor out of range: 4294967296",
            ),
            (
                &["launch", "--keep-fd", "03", "--", "/x"],
                "not a number: 03",
            ),
            (&["launch", "--keep-fd", "", "--", "/x"], "not a number: "),
            (
                &["launch", "--keep-fd", "-1", "--", "/x"],
                "not a number: -1",
            ),
            (
                &["launch", "--keep-fd", "99999999999999999999", "--", "/x"],
                "not a number: 99999999999999999999",
            ),
            (
                &["launch", "--limit", "files", "--", "/x"],
                "not a limit: files",
            ),
            (
                &["launch", "--limit", "procs=1", "--", "/x"],
                "unknown limit: procs",
            ),
            (
                &["launch", "--limit", "cpu=x", "--", "/x"],
                "not a number: x",
            ),
            (
                &[
                    "launch",
                    "--seatbelt-profile",
                    "a",
                    "--seatbelt-profile",
                    "b",
                    "--",
                    "/x",
                ],
                "--seatbelt-profile given twice",
            ),
            (
                &["launch", "--bogus", "1", "--", "/x"],
                "unknown option: --bogus",
            ),
        ];
        for (list, reason) in cases {
            assert_eq!(parse(&args(list)), Err((*reason).to_string()), "{list:?}");
        }
    }

    #[test]
    fn hands_a_launch_back_to_the_caller() {
        let Action::Launch(spec) =
            *run(&args(&["launch", "--", "/bin/true", "a"]), none).unwrap_err()
        else {
            panic!("not a launch");
        };
        assert_eq!(
            (spec.program.as_str(), spec.args),
            ("/bin/true", vec!["a".to_string()])
        );
    }

    #[test]
    fn hands_a_reap_back_and_refuses_a_malformed_one() {
        assert_eq!(
            *run(&args(&["reap", "--tmp", "/t/x"]), none).unwrap_err(),
            Action::Reap(ReapSpec {
                tmp: "/t/x".to_string(),
                count_only: false
            })
        );
        assert_eq!(
            *run(&args(&["reap", "--count", "--tmp", "/t/x"]), none).unwrap_err(),
            Action::Reap(ReapSpec {
                tmp: "/t/x".to_string(),
                count_only: true
            })
        );
        for (list, reason) in [
            (&["reap"][..], "missing --tmp"),
            (&["reap", "--tmp"][..], "--tmp needs a value"),
            (
                &["reap", "--tmp", "t"][..],
                "not a canonical absolute path: t",
            ),
            (
                &["reap", "--tmp", "/a", "--tmp", "/b"][..],
                "--tmp given twice",
            ),
            (
                &["reap", "--count", "--count", "--tmp", "/a"][..],
                "--count given twice",
            ),
            (&["reap", "--pid", "1"][..], "unknown option: --pid"),
        ] {
            assert_eq!(parse(&args(list)), Err(reason.to_string()), "{list:?}");
        }
    }

    #[test]
    fn reports_the_probe_and_refuses_anything_below_the_minimum() {
        let ok = Probe {
            platform: "linux",
            landlock_abi: Some(MIN_LANDLOCK_ABI),
            seccomp: true,
            seatbelt: false,
        };
        let out = run(&args(&["probe"]), || ok).unwrap();
        assert_eq!(out.code, EXIT_OK);
        assert_eq!(
            out.stdout,
            "platform=linux\nlandlock_abi=6\nlandlock_min_abi=6\nseccomp=true\nseatbelt=false\nusable=true\n"
        );
        assert!(
            !Probe {
                landlock_abi: Some(MIN_LANDLOCK_ABI - 1),
                ..ok
            }
            .usable()
        );
        assert!(
            !Probe {
                seccomp: false,
                ..ok
            }
            .usable()
        );
        let out = run(&args(&["probe"]), none).unwrap();
        assert_eq!(out.code, EXIT_UNAVAILABLE);
        assert_eq!(
            out.stdout,
            "platform=linux\nlandlock_abi=none\nlandlock_min_abi=6\nseccomp=false\nseatbelt=false\nusable=false\n"
        );
        let mac = Probe {
            platform: "macos",
            landlock_abi: None,
            seccomp: false,
            seatbelt: true,
        };
        assert!(mac.usable());
        assert!(
            !Probe {
                seatbelt: false,
                ..mac
            }
            .usable()
        );
        assert!(
            !Probe {
                platform: "other",
                landlock_abi: Some(10),
                seccomp: true,
                seatbelt: true
            }
            .usable()
        );
        assert_eq!(
            failure(EXIT_UNAVAILABLE, "x", "unavailable.sandbox").stderr,
            "sandbox-helper: x (unavailable.sandbox)\n"
        );
    }
}
