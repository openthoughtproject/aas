//! The system calls: scrubbing what a process inherits, Landlock and seccomp on Linux, `sandbox-exec`
//! on macOS, then `execve`. This module replaces the helper's own process image, so its success path
//! leaves no coverage profile behind; the escape suite (`test/sandbox`) exercises it end to end on both
//! platforms instead (ADR 0007).
#![allow(unsafe_code)]

use crate::{EXIT_UNAVAILABLE, EXIT_USAGE, LaunchSpec, Limit, Outcome, Probe, ReapSpec, failure};
use std::ffi::CString;

fn errno_text() -> String {
    std::io::Error::last_os_error().to_string()
}

fn unavailable(what: &str) -> Outcome {
    failure(
        EXIT_UNAVAILABLE,
        &format!("{what}: {}", errno_text()),
        "unavailable.sandbox",
    )
}

fn cstring(s: &str) -> Result<CString, Outcome> {
    CString::new(s).map_err(|_| {
        failure(
            EXIT_USAGE,
            "a NUL byte in an argument",
            "usage.invalid_argument",
        )
    })
}

/// Keeps 0, 1, 2 and the listed descriptors open across exec; closes everything else.
fn scrub_descriptors(keep: &[i32]) -> Result<(), Outcome> {
    let mut kept: Vec<i32> = keep.to_vec();
    kept.sort_unstable();
    kept.dedup();
    for fd in &kept {
        // SAFETY: fcntl on an integer descriptor; failure is reported, not assumed.
        let flags = unsafe { libc::fcntl(*fd, libc::F_GETFD) };
        let set = if flags < 0 {
            -1
        } else {
            // SAFETY: as above, clearing only close-on-exec on a descriptor just read.
            unsafe { libc::fcntl(*fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) }
        };
        if set < 0 {
            return Err(unavailable(&format!("descriptor {fd} to keep is not open")));
        }
    }
    close_others(&kept)
}

#[cfg(target_os = "linux")]
fn close_others(kept: &[i32]) -> Result<(), Outcome> {
    let mut from: u32 = 3;
    for fd in kept.iter().map(|fd| fd.unsigned_abs()).chain([u32::MAX]) {
        if fd > from {
            // SAFETY: close_range(2) on a range of integer descriptors (Linux 5.9+).
            if unsafe { libc::syscall(libc::SYS_close_range, from, fd - 1, 0u32) } != 0 {
                return Err(unavailable("close_range"));
            }
        }
        from = fd.saturating_add(1);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn close_others(kept: &[i32]) -> Result<(), Outcome> {
    // macOS has no close_range: list /dev/fd, then close what is not kept. The listing's own descriptor
    // is closed when the iterator is dropped, before the loop runs.
    let open: Vec<i32> = std::fs::read_dir("/dev/fd")
        .map_err(|_| unavailable("listing /dev/fd"))?
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .collect();
    for fd in open.into_iter().filter(|fd| *fd > 2 && !kept.contains(fd)) {
        // SAFETY: closing an integer descriptor; EBADF for the listing's own, already closed, is harmless.
        unsafe { libc::close(fd) };
    }
    Ok(())
}

fn apply_limits(limits: &[Limit]) -> Result<(), Outcome> {
    // Never a core dump: it would write the process's memory, secrets included, to disk.
    let none = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: setrlimit with a valid struct.
    if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) } != 0 {
        return Err(unavailable("setrlimit core"));
    }
    for l in limits {
        let (resource, value) = match *l {
            Limit::Files(n) => (libc::RLIMIT_NOFILE, n),
            Limit::Cpu(n) => (libc::RLIMIT_CPU, n),
            Limit::FileSize(n) => (libc::RLIMIT_FSIZE, n),
            Limit::Memory(n) => (libc::RLIMIT_AS, n),
            Limit::Processes(n) => (libc::RLIMIT_NPROC, n),
        };
        if cfg!(target_os = "macos") && matches!(l, Limit::Memory(_)) {
            return Err(failure(
                EXIT_USAGE,
                "macOS does not enforce a memory limit; refusing to pretend it does",
                "usage.invalid_argument",
            ));
        }
        // A limit only ever tightens: one above the current hard limit is clamped to it. Soft and hard
        // are set alike, so the confined process cannot raise them again.
        let mut current = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: getrlimit into a valid struct.
        if unsafe { libc::getrlimit(resource, &mut current) } != 0 {
            return Err(unavailable("getrlimit"));
        }
        let value = (value as libc::rlim_t).min(current.rlim_max);
        let r = libc::rlimit {
            rlim_cur: value,
            rlim_max: value,
        };
        // SAFETY: setrlimit with a valid struct.
        if unsafe { libc::setrlimit(resource, &r) } != 0 {
            return Err(unavailable("setrlimit"));
        }
    }
    Ok(())
}

fn exec(program: &str, args: &[String], env: &[(String, String)]) -> Outcome {
    let run = || -> Result<Outcome, Outcome> {
        let path = cstring(program)?;
        let argv: Vec<CString> = std::iter::once(program)
            .chain(args.iter().map(String::as_str))
            .map(cstring)
            .collect::<Result<_, _>>()?;
        let envp: Vec<CString> = env
            .iter()
            .map(|(k, v)| cstring(&format!("{k}={v}")))
            .collect::<Result<_, _>>()?;
        let mut argv_ptrs: Vec<*const libc::c_char> = argv.iter().map(|a| a.as_ptr()).collect();
        argv_ptrs.push(std::ptr::null());
        let mut envp_ptrs: Vec<*const libc::c_char> = envp.iter().map(|e| e.as_ptr()).collect();
        envp_ptrs.push(std::ptr::null());
        // SAFETY: NUL-terminated strings and NULL-terminated arrays that outlive the call.
        unsafe { libc::execve(path.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr()) };
        Ok(unavailable(&format!("could not start {program}")))
    };
    run().unwrap_or_else(|e| e)
}

fn change_directory(cwd: Option<&String>) -> Result<(), Outcome> {
    if let Some(dir) = cwd {
        std::env::set_current_dir(dir).map_err(|_| unavailable(&format!("cannot enter {dir}")))?;
    }
    Ok(())
}

/// Confines the current process as the spec says and replaces it with the program. Returns only on
/// failure; it never runs the program unconfined.
pub fn launch(spec: &LaunchSpec) -> Outcome {
    let prepared = scrub_descriptors(&spec.keep_fds)
        .and_then(|()| apply_limits(&spec.limits))
        .and_then(|()| change_directory(spec.cwd.as_ref()))
        .and_then(|()| platform::confine(spec));
    match prepared {
        Ok((program, args)) => exec(&program, &args, &spec.env),
        Err(outcome) => outcome,
    }
}

pub fn probe() -> Probe {
    platform::probe()
}

/// Kills (or counts) every process confined by one sandbox: macOS only.
pub fn reap(spec: &ReapSpec) -> Outcome {
    platform::reap(spec)
}

#[cfg(target_os = "linux")]
pub fn syscall_numbers() -> Vec<(&'static str, i64)> {
    platform::syscall_numbers()
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

    pub fn probe() -> Probe {
        let seatbelt = std::fs::metadata(SANDBOX_EXEC).is_ok_and(|m| m.is_file());
        Probe {
            platform: "macos",
            landlock_abi: None,
            seccomp: false,
            seatbelt,
        }
    }

    /// On macOS the confinement is the Seatbelt profile, applied by `sandbox-exec` as it starts the program.
    pub fn confine(spec: &LaunchSpec) -> Result<(String, Vec<String>), Outcome> {
        let profile = spec.seatbelt_profile.as_ref().ok_or_else(|| {
            failure(
                EXIT_USAGE,
                "macOS needs --seatbelt-profile",
                "usage.invalid_argument",
            )
        })?;
        if spec.allow_connect.is_some() {
            return Err(failure(
                EXIT_USAGE,
                "--allow-connect is Linux only; on macOS the profile allows the port",
                "usage.invalid_argument",
            ));
        }
        if !spec.paths.is_empty() {
            return Err(failure(
                EXIT_USAGE,
                "--path rules are Linux only; on macOS they are in the profile",
                "usage.invalid_argument",
            ));
        }
        let args = [
            "-p".to_string(),
            profile.clone(),
            "--".to_string(),
            spec.program.clone(),
        ]
        .into_iter()
        .chain(spec.args.iter().cloned())
        .collect();
        Ok((SANDBOX_EXEC.to_string(), args))
    }

    unsafe extern "C" {
        // libsystem_sandbox: whether a process's sandbox allows an operation (0 allowed, 1 denied, -1 error).
        fn sandbox_check(
            pid: libc::pid_t,
            operation: *const libc::c_char,
            filter: libc::c_int,
            ...
        ) -> libc::c_int;
        // libproc: every process id on the machine.
        fn proc_listallpids(buffer: *mut libc::c_void, size: libc::c_int) -> libc::c_int;
    }
    const FILTER_NONE: libc::c_int = 0;
    const FILTER_PATH: libc::c_int = 1;
    const CHECK_NO_REPORT: libc::c_int = 0x4000_0000;

    /// The processes, other than this one, that are sandboxed, whose sandbox may read `tmp` (an attempt's private
    /// temporary folder) and may not read the folder that holds it. Only that attempt's sandbox does both: another
    /// attempt's may read neither, and a system sandbox broad enough to read `tmp` reads its parent too.
    fn members(tmp: &CString, parent: &CString) -> Vec<libc::pid_t> {
        let read = c"file-read-data";
        // SAFETY: a null buffer of size 0 only asks for the count; nothing is written.
        let n = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
        let Ok(n) = usize::try_from(n) else {
            return Vec::new();
        };
        // Room for processes started between the two calls.
        let mut pids: Vec<libc::pid_t> = vec![0; n + 256];
        let bytes = libc::c_int::try_from(pids.len() * std::mem::size_of::<libc::pid_t>())
            .unwrap_or(libc::c_int::MAX);
        // SAFETY: the buffer holds `bytes` bytes of pid_t, and the call writes at most that many.
        let got = unsafe { proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(usize::try_from(got).unwrap_or(0).min(pids.len()));
        let me = libc::pid_t::try_from(std::process::id()).unwrap_or(0);
        pids.into_iter()
            .filter(|&pid| pid > 1 && pid != me)
            .filter(|&pid| {
                // SAFETY: the operation is null with no filter: it only asks whether the process is sandboxed.
                let boxed = unsafe { sandbox_check(pid, std::ptr::null(), FILTER_NONE) } == 1;
                let may = |path: &CString| {
                    // SAFETY: both strings are NUL-terminated and outlive the call; the variadic argument is the path.
                    unsafe {
                        sandbox_check(
                            pid,
                            read.as_ptr(),
                            FILTER_PATH | CHECK_NO_REPORT,
                            path.as_ptr(),
                        )
                    }
                };
                boxed && may(tmp) == 0 && may(parent) == 1
            })
            .collect()
    }

    pub fn reap(spec: &ReapSpec) -> Outcome {
        let parent = std::path::Path::new(&spec.tmp)
            .parent()
            .and_then(|p| p.to_str())
            .unwrap_or("/");
        let (tmp, parent) = match (cstring(&spec.tmp), cstring(parent)) {
            (Err(outcome), _) | (_, Err(outcome)) => return outcome,
            _ if spec.tmp == "/" => {
                return failure(
                    EXIT_USAGE,
                    "--tmp must be a folder below the root",
                    "usage.invalid_argument",
                );
            }
            (Ok(t), Ok(p)) => (t, p),
        };
        if spec.count_only {
            return Outcome {
                code: crate::EXIT_OK,
                stdout: format!("left={}\n", members(&tmp, &parent).len()),
                stderr: String::new(),
            };
        }
        let mut killed = 0usize;
        for _ in 0..50 {
            let found = members(&tmp, &parent);
            if found.is_empty() {
                return Outcome {
                    code: crate::EXIT_OK,
                    stdout: format!("killed={killed}\nleft=0\n"),
                    stderr: String::new(),
                };
            }
            for pid in found {
                // SAFETY: kill only sends a signal; a process that has gone meanwhile makes it fail harmlessly.
                if unsafe { libc::kill(pid, libc::SIGKILL) } == 0 {
                    killed += 1;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let left = members(&tmp, &parent).len();
        Outcome {
            code: if left == 0 {
                crate::EXIT_OK
            } else {
                EXIT_UNAVAILABLE
            },
            stdout: format!("killed={killed}\nleft={left}\n"),
            stderr: String::new(),
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use crate::Access;
    use crate::seccomp::{self, Arch, Insn};

    /// Linux needs no reap: the keeper, a child subreaper, kills every descendant of an attempt.
    pub fn reap(_spec: &ReapSpec) -> Outcome {
        failure(
            EXIT_USAGE,
            "reap is for macOS; on Linux the keeper stops every process",
            "usage.invalid_argument",
        )
    }

    const CREATE_RULESET_VERSION: u32 = 1;
    const RULE_PATH_BENEATH: u32 = 1;

    // Filesystem rights (uapi/linux/landlock.h).
    const EXECUTE: u64 = 1 << 0;
    const WRITE_FILE: u64 = 1 << 1;
    const READ_FILE: u64 = 1 << 2;
    const READ_DIR: u64 = 1 << 3;
    const MAKE_CHAR: u64 = 1 << 6;
    const MAKE_DIR: u64 = 1 << 7;
    const MAKE_REG: u64 = 1 << 8;
    const MAKE_BLOCK: u64 = 1 << 11;
    const TRUNCATE: u64 = 1 << 14;
    const IOCTL_DEV: u64 = 1 << 15;
    /// Every filesystem right up to ABI 6 (bits 0 to 15).
    const ALL_FS: u64 = (1 << 16) - 1;
    /// The rights that apply to a file rather than a directory.
    const FILE_RIGHTS: u64 = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV;
    const NET_BIND_TCP: u64 = 1 << 0;
    const NET_CONNECT_TCP: u64 = 1 << 1;
    const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1 << 0;
    const SCOPE_SIGNAL: u64 = 1 << 1;

    #[repr(C)]
    struct RulesetAttr {
        handled_access_fs: u64,
        handled_access_net: u64,
        scoped: u64,
    }

    #[repr(C, packed)]
    struct PathBeneathAttr {
        allowed_access: u64,
        parent_fd: i32,
    }

    #[repr(C)]
    struct SockFprog {
        len: u16,
        filter: *const Insn,
    }

    pub fn rights(access: Access) -> u64 {
        match access {
            Access::Read => EXECUTE | READ_FILE | READ_DIR,
            Access::Write => ALL_FS & !(MAKE_CHAR | MAKE_BLOCK),
            Access::List => READ_DIR,
            Access::ListCreate => READ_DIR | MAKE_REG | MAKE_DIR,
            Access::Device => READ_FILE | WRITE_FILE | TRUNCATE | IOCTL_DEV,
        }
    }

    fn landlock_abi() -> Option<u32> {
        // SAFETY: the documented version query: no attribute, size 0, the version flag.
        let v = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                std::ptr::null::<RulesetAttr>(),
                0usize,
                CREATE_RULESET_VERSION,
            )
        };
        u32::try_from(v).ok().filter(|v| *v > 0)
    }

    fn seccomp_filters() -> bool {
        let action: u32 = seccomp::RET_KILL_PROCESS;
        // SAFETY: SECCOMP_GET_ACTION_AVAIL (2) reads one u32.
        unsafe { libc::syscall(libc::SYS_seccomp, 2u32, 0u32, &action) == 0 }
    }

    pub fn probe() -> Probe {
        Probe {
            platform: "linux",
            landlock_abi: landlock_abi(),
            seccomp: seccomp_filters(),
            seatbelt: false,
        }
    }

    fn arch() -> Arch {
        if cfg!(target_arch = "x86_64") {
            Arch::X86_64
        } else {
            Arch::Aarch64
        }
    }

    /// The path a descriptor actually names, from /proc/self/fd.
    fn real_path(fd: i32) -> Option<String> {
        std::fs::read_link(format!("/proc/self/fd/{fd}"))
            .ok()?
            .into_os_string()
            .into_string()
            .ok()
    }

    fn add_path(ruleset: i32, access: Access, path: &str) -> Result<(), Outcome> {
        // `/proc/self` means this process's own directory, read-only (a Bun binary reads its own
        // `/proc/self/exe`). It is resolved here, in the process that becomes the program, so after the
        // supervisor's fork it names the agent and never another process.
        let own;
        let path = if path == "/proc/self" {
            if access != Access::Read {
                return Err(failure(
                    EXIT_USAGE,
                    "/proc/self may only be read",
                    "usage.invalid_argument",
                ));
            }
            // SAFETY: getpid has no preconditions.
            own = format!("/proc/{}", unsafe { libc::getpid() });
            own.as_str()
        } else {
            path
        };
        let c = cstring(path)?;
        // SAFETY: open with O_PATH | O_NOFOLLOW: a handle for the rule, never read, never a symlink's target.
        let fd = unsafe {
            libc::open(
                c.as_ptr(),
                libc::O_PATH | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            // A path that does not exist grants nothing; anything else is a failure.
            let missing = std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT);
            return if missing {
                Ok(())
            } else {
                Err(unavailable(&format!("cannot open {path}")))
            };
        }
        // SAFETY: fstat into a zeroed struct.
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: fstat writes only into `st`, which is ours and large enough; its result is checked.
        let kind = if unsafe { libc::fstat(fd, &mut st) } == 0 {
            st.st_mode & libc::S_IFMT
        } else {
            0
        };
        let allowed = if kind == libc::S_IFDIR {
            rights(access)
        } else {
            rights(access) & FILE_RIGHTS
        };
        // A rule is only ever for the path itself: a symlink anywhere along it (the last component, or a
        // directory swapped for a link) would grant the link's target instead, so it is refused.
        let result = if kind == libc::S_IFLNK || real_path(fd).as_deref() != Some(path) {
            Err(failure(
                EXIT_USAGE,
                &format!("{path} is not its own real path (a symlink, or one along the way)"),
                "usage.invalid_argument",
            ))
        } else if allowed == 0 {
            Err(failure(
                EXIT_USAGE,
                &format!("{path} is a file; that access class is for directories"),
                "usage.invalid_argument",
            ))
        } else {
            let attr = PathBeneathAttr {
                allowed_access: allowed,
                parent_fd: fd,
            };
            // SAFETY: a valid ruleset descriptor and attribute.
            let added = unsafe {
                libc::syscall(
                    libc::SYS_landlock_add_rule,
                    ruleset,
                    RULE_PATH_BENEATH,
                    &attr,
                    0u32,
                )
            } == 0;
            if added {
                Ok(())
            } else {
                Err(unavailable(&format!("landlock rule for {path}")))
            }
        };
        // SAFETY: closing the handle we opened.
        unsafe { libc::close(fd) };
        result
    }

    fn landlock(paths: &[(Access, String)]) -> Result<(), Outcome> {
        let abi = landlock_abi().unwrap_or(0);
        if abi < crate::MIN_LANDLOCK_ABI {
            return Err(failure(
                EXIT_UNAVAILABLE,
                &format!(
                    "Landlock ABI {abi} is below the required {}",
                    crate::MIN_LANDLOCK_ABI
                ),
                "unavailable.sandbox",
            ));
        }
        let attr = RulesetAttr {
            handled_access_fs: ALL_FS,
            handled_access_net: NET_BIND_TCP | NET_CONNECT_TCP,
            scoped: SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL,
        };
        // SAFETY: a valid attribute of its own size.
        let created = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                &attr,
                std::mem::size_of::<RulesetAttr>(),
                0u32,
            )
        };
        let ruleset = i32::try_from(created)
            .ok()
            .filter(|fd| *fd >= 0)
            .ok_or_else(|| unavailable("landlock_create_ruleset"))?;
        let added = paths
            .iter()
            .try_for_each(|(access, path)| add_path(ruleset, *access, path));
        // SAFETY: restrict_self on our own ruleset.
        let restricted = added.and_then(|()| {
            // SAFETY: landlock_restrict_self with our own ruleset descriptor and no flags; its result is checked.
            if unsafe { libc::syscall(libc::SYS_landlock_restrict_self, ruleset, 0u32) } == 0 {
                Ok(())
            } else {
                Err(unavailable("landlock_restrict_self"))
            }
        });
        // SAFETY: closing the ruleset descriptor; the restriction stays in force.
        unsafe { libc::close(ruleset) };
        restricted
    }

    /// Installs the filter. Supervised, it returns the listener the supervisor reads `connect` calls from.
    fn install_seccomp(supervised: bool) -> Result<Option<i32>, Outcome> {
        let program = seccomp::program_with(arch(), supervised);
        let len =
            u16::try_from(program.len()).map_err(|_| unavailable("seccomp program too long"))?;
        let prog = SockFprog {
            len,
            filter: program.as_ptr(),
        };
        let flags: u32 = if supervised {
            SECCOMP_FILTER_FLAG_NEW_LISTENER
        } else {
            0
        };
        // SAFETY: SECCOMP_SET_MODE_FILTER (1) with a program that outlives the call.
        let r = unsafe { libc::syscall(libc::SYS_seccomp, 1u32, flags, &prog) };
        if r < 0 {
            return Err(unavailable("seccomp"));
        }
        Ok(if supervised {
            i32::try_from(r).ok()
        } else {
            None
        })
    }

    const SECCOMP_FILTER_FLAG_NEW_LISTENER: u32 = 1 << 3;
    const NOTIF_RECV: libc::c_ulong = 0xc050_2100;
    const NOTIF_SEND: libc::c_ulong = 0xc018_2101;
    const NOTIF_ID_VALID: libc::c_ulong = 0x4008_2102;
    const NOTIF_ADDFD: libc::c_ulong = 0x4018_2103;
    const ADDFD_FLAG_SETFD: u32 = 1;

    #[repr(C)]
    #[derive(Default)]
    struct SeccompData {
        nr: i32,
        arch: u32,
        ip: u64,
        args: [u64; 6],
    }
    #[repr(C)]
    #[derive(Default)]
    struct Notif {
        id: u64,
        pid: u32,
        flags: u32,
        data: SeccompData,
    }
    #[repr(C)]
    struct NotifResp {
        id: u64,
        val: i64,
        error: i32,
        flags: u32,
    }
    #[repr(C)]
    struct NotifAddfd {
        id: u64,
        flags: u32,
        srcfd: u32,
        newfd: u32,
        newfd_flags: u32,
    }

    /// Sends one descriptor over a Unix socket (SCM_RIGHTS).
    fn send_fd(sock: i32, fd: i32) -> bool {
        let mut byte = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut space = [0u8; 64];
        // SAFETY: a msghdr over local buffers with room for one descriptor.
        unsafe {
            let mut msg: libc::msghdr = std::mem::zeroed();
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = space.as_mut_ptr().cast();
            msg.msg_controllen = libc::CMSG_SPACE(std::mem::size_of::<i32>() as u32) as _;
            let cmsg = libc::CMSG_FIRSTHDR(&msg);
            (*cmsg).cmsg_level = libc::SOL_SOCKET;
            (*cmsg).cmsg_type = libc::SCM_RIGHTS;
            (*cmsg).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<i32>() as u32) as _;
            std::ptr::copy_nonoverlapping(
                (&raw const fd).cast::<u8>(),
                libc::CMSG_DATA(cmsg),
                std::mem::size_of::<i32>(),
            );
            libc::sendmsg(sock, &msg, 0) == 1
        }
    }

    /// Receives one descriptor sent with `send_fd`; None at end of stream.
    fn recv_fd(sock: i32) -> Option<i32> {
        let mut byte = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut space = [0u8; 64];
        // SAFETY: a msghdr over local buffers; the descriptor is read only if the kernel delivered one.
        unsafe {
            let mut msg: libc::msghdr = std::mem::zeroed();
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = space.as_mut_ptr().cast();
            msg.msg_controllen = space.len() as _;
            if libc::recvmsg(sock, &mut msg, libc::MSG_CMSG_CLOEXEC) != 1 {
                return None;
            }
            let cmsg = libc::CMSG_FIRSTHDR(&msg);
            if cmsg.is_null()
                || (*cmsg).cmsg_level != libc::SOL_SOCKET
                || (*cmsg).cmsg_type != libc::SCM_RIGHTS
            {
                return None;
            }
            let mut fd: i32 = -1;
            std::ptr::copy_nonoverlapping(
                libc::CMSG_DATA(cmsg),
                (&raw mut fd).cast::<u8>(),
                std::mem::size_of::<i32>(),
            );
            Some(fd)
        }
    }

    /// True if the agent asked for exactly 127.0.0.1:<port>, read from its memory. A wrong answer here can
    /// only refuse: the supervisor connects to the relay itself, whatever the memory says afterwards.
    fn asks_for_relay(pid: u32, addr: u64, len: u64, port: u16) -> bool {
        if len < 16 {
            return false;
        }
        let mut buf = [0u8; 16];
        let local = libc::iovec {
            iov_base: buf.as_mut_ptr().cast(),
            iov_len: 16,
        };
        let remote = libc::iovec {
            iov_base: addr as *mut libc::c_void,
            iov_len: 16,
        };
        // SAFETY: reading 16 bytes of the child's memory into a local buffer.
        let read = unsafe { libc::process_vm_readv(pid as libc::pid_t, &local, 1, &remote, 1, 0) };
        // sockaddr_in: family (host order u16), port (network order), address (network order).
        read == 16
            && u16::from_ne_bytes([buf[0], buf[1]]) == libc::AF_INET as u16
            && u16::from_be_bytes([buf[2], buf[3]]) == port
            && buf[4..8] == [127, 0, 0, 1]
    }

    /// Opens the supervisor's own connection to the relay, matching the agent's blocking mode.
    fn connect_relay(port: u16, nonblocking: bool) -> Option<i32> {
        // SAFETY: a new socket and a connect to a local address built here.
        unsafe {
            let s = libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
            if s < 0 {
                return None;
            }
            let mut sa: libc::sockaddr_in = std::mem::zeroed();
            sa.sin_family = libc::AF_INET as libc::sa_family_t;
            sa.sin_port = port.to_be();
            sa.sin_addr = libc::in_addr {
                s_addr: u32::from_ne_bytes([127, 0, 0, 1]),
            };
            let ok = libc::connect(
                s,
                (&raw const sa).cast(),
                std::mem::size_of::<libc::sockaddr_in>() as u32,
            ) == 0;
            if ok && nonblocking {
                let fl = libc::fcntl(s, libc::F_GETFL);
                libc::fcntl(s, libc::F_SETFL, fl | libc::O_NONBLOCK);
            }
            if ok {
                Some(s)
            } else {
                libc::close(s);
                None
            }
        }
    }

    /// The agent's file-status and descriptor flags for one descriptor, through a pidfd copy of it.
    fn agent_fd_flags(pid: u32, fd: i32) -> (bool, bool) {
        // SAFETY: pidfd_open and pidfd_getfd on our own child; the copies are closed here.
        unsafe {
            let pidfd = libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0u32) as i32;
            if pidfd < 0 {
                return (false, true);
            }
            let copy = libc::syscall(libc::SYS_pidfd_getfd, pidfd, fd, 0u32) as i32;
            libc::close(pidfd);
            if copy < 0 {
                return (false, true);
            }
            let nonblocking = libc::fcntl(copy, libc::F_GETFL) & libc::O_NONBLOCK != 0;
            libc::close(copy);
            // Close-on-exec belongs to the descriptor slot, which pidfd_getfd does not copy: keep it set,
            // the safe choice for a connection the agent's children should not inherit.
            (nonblocking, true)
        }
    }

    /// Waits up to `ms` for a `connect` call and answers it. False once no process is left under the
    /// filter (or the listener fails), after which there is nothing more to answer.
    fn answer(listener: i32, port: u16, connect_nr: u32, ms: i32) -> bool {
        {
            let mut poll = libc::pollfd {
                fd: listener,
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: poll on one descriptor.
            let r = unsafe { libc::poll(&mut poll, 1, ms) };
            if r < 0 {
                return std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR);
            }
            if r == 0 {
                return true;
            }
            if poll.revents & libc::POLLIN == 0 {
                return false; // POLLHUP: no process is left under the filter.
            }
            let mut req = Notif::default();
            // SAFETY: receiving one notification into a struct of the kernel's layout.
            if unsafe { libc::ioctl(listener, NOTIF_RECV, &mut req) } != 0 {
                return true;
            }
            let mut resp = NotifResp {
                id: req.id,
                val: 0,
                error: -libc::EPERM,
                flags: 0,
            };
            let is_connect = u32::try_from(req.data.nr).ok() == Some(connect_nr);
            if is_connect && asks_for_relay(req.pid, req.data.args[1], req.data.args[2], port) {
                let target = req.data.args[0] as i32;
                let (nonblocking, cloexec) = agent_fd_flags(req.pid, target);
                // SAFETY: checking the notification is still live before acting on it.
                let live = unsafe { libc::ioctl(listener, NOTIF_ID_VALID, &req.id) } == 0;
                if live {
                    match connect_relay(port, nonblocking) {
                        Some(conn) => {
                            let add = NotifAddfd {
                                id: req.id,
                                flags: ADDFD_FLAG_SETFD,
                                srcfd: conn as u32,
                                newfd: target as u32,
                                newfd_flags: if cloexec { libc::O_CLOEXEC as u32 } else { 0 },
                            };
                            // SAFETY: placing our connected socket into the agent at its own descriptor number.
                            let placed = unsafe { libc::ioctl(listener, NOTIF_ADDFD, &add) } >= 0;
                            // SAFETY: our copy is no longer needed either way.
                            unsafe { libc::close(conn) };
                            if placed {
                                resp.error = 0;
                            }
                        }
                        None => resp.error = -libc::ECONNREFUSED,
                    }
                }
            }
            // SAFETY: answering the notification we received.
            unsafe { libc::ioctl(listener, NOTIF_SEND, &resp) };
            true
        }
    }

    static TERMINATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    extern "C" fn on_terminate(_: libc::c_int) {
        TERMINATE.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Every process below `root`, read from /proc: each process's parent is the fourth field of its stat.
    fn descendants(root: i32) -> Vec<i32> {
        let mut parent_of: Vec<(i32, i32)> = Vec::new();
        if let Ok(entries) = std::fs::read_dir("/proc") {
            for e in entries.flatten() {
                let Some(pid) = e.file_name().to_str().and_then(|n| n.parse::<i32>().ok()) else {
                    continue;
                };
                let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
                    continue;
                };
                // The command name may hold spaces and parentheses: the fields start after the last ')'.
                let ppid = stat
                    .rsplit_once(')')
                    .and_then(|(_, rest)| rest.split_whitespace().nth(1))
                    .and_then(|p| p.parse::<i32>().ok());
                if let Some(ppid) = ppid {
                    parent_of.push((pid, ppid));
                }
            }
        }
        let mut found = vec![root];
        let mut i = 0;
        while i < found.len() {
            let p = found[i];
            found.extend(parent_of.iter().filter(|(_, pp)| *pp == p).map(|(c, _)| *c));
            i += 1;
        }
        found.remove(0);
        found
    }

    /// Kills every process below this one and reaps them, until none is left. As a child subreaper this
    /// process inherits any orphan below it, including one that left the attempt's process group or
    /// session, so nothing the attempt started can outlive it.
    fn kill_everything_below() {
        // SAFETY: getpid has no preconditions.
        let me = unsafe { libc::getpid() };
        loop {
            let below = descendants(me);
            for pid in &below {
                // SAFETY: killing a process below this one.
                unsafe { libc::kill(*pid, libc::SIGKILL) };
            }
            let mut status = 0;
            loop {
                // SAFETY: reaping any child that has exited.
                let r = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
                if r <= 0 {
                    if r < 0 && below.is_empty() {
                        return; // ECHILD and nothing below: done.
                    }
                    break;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    /// Forks: the child confines itself and becomes the program; this process stays as its keeper and
    /// exits with the child's status. The keeper is a child subreaper, so every process the attempt starts
    /// stays below it even after leaving the attempt's process group or session; when the program exits,
    /// or the keeper is told to stop (SIGTERM), it kills everything below it before exiting. With a relay
    /// port it is also the connection supervisor. Returns only in the child.
    fn fork_keeper(spec: &LaunchSpec, port: Option<u16>) -> Result<(), Outcome> {
        // SAFETY: prctl(PR_SET_CHILD_SUBREAPER) on this process only.
        if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
            return Err(unavailable("child subreaper"));
        }
        let mut pair = [-1i32; 2];
        // SAFETY: a socketpair to carry the listener from child to parent.
        if unsafe {
            libc::socketpair(
                libc::AF_UNIX,
                libc::SOCK_STREAM | libc::SOCK_CLOEXEC,
                0,
                pair.as_mut_ptr(),
            )
        } != 0
        {
            return Err(unavailable("socketpair"));
        }
        // SAFETY: fork in a single-threaded helper.
        let child = unsafe { libc::fork() };
        if child < 0 {
            return Err(unavailable("fork"));
        }
        if child == 0 {
            // SAFETY: closing the parent's end.
            unsafe { libc::close(pair[0]) };
            // SAFETY: getppid takes no arguments and cannot fail.
            let parent = unsafe { libc::getppid() };
            // SAFETY: prctl with integer arguments only; its result is checked.
            let signalled = unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) };
            // SAFETY: as above; a parent that died before the signal was set is caught here.
            let now = unsafe { libc::getppid() };
            if signalled != 0 || now != parent {
                return Err(unavailable("parent-death signal"));
            }
            landlock(&spec.paths)?;
            if port.is_some() {
                let listener =
                    install_seccomp(true)?.ok_or_else(|| unavailable("seccomp listener"))?;
                if !send_fd(pair[1], listener) {
                    return Err(unavailable("handing over the listener"));
                }
                // SAFETY: the supervisor holds its copy now.
                unsafe { libc::close(listener) };
            } else {
                install_seccomp(false)?;
            }
            // SAFETY: done with our end.
            unsafe { libc::close(pair[1]) };
            return Ok(());
        }
        // The keeper.
        // SAFETY: closing the child's end.
        unsafe { libc::close(pair[1]) };
        // SAFETY: installing a handler that only sets a flag.
        unsafe {
            libc::signal(
                libc::SIGTERM,
                on_terminate as *const () as libc::sighandler_t,
            )
        };
        let mut listener = match port {
            Some(_) => recv_fd(pair[0]),
            None => None,
        };
        // SAFETY: done with the pair.
        unsafe { libc::close(pair[0]) };
        // No Landlock layer of its own: Landlock lets a process read another's memory only within its own
        // domain or one nested in it, and the agent's domain was made after the fork. The keeper is this
        // small loop and nothing else; it runs no agent input but the address it checks.
        let connect_nr = seccomp::Arch::table(arch()).connect;
        let mut status = 0;
        let mut exited = false;
        while !TERMINATE.load(std::sync::atomic::Ordering::SeqCst) {
            // SAFETY: checking whether our child has exited, without blocking.
            if unsafe { libc::waitpid(child, &mut status, libc::WNOHANG) } == child {
                exited = true;
                break;
            }
            match (listener, port) {
                (Some(l), Some(p)) => {
                    if !answer(l, p, connect_nr, 100) {
                        listener = None;
                    }
                }
                _ => std::thread::sleep(std::time::Duration::from_millis(50)),
            }
        }
        kill_everything_below();
        let code = if exited && libc::WIFEXITED(status) {
            libc::WEXITSTATUS(status)
        } else {
            128 + if exited {
                libc::WTERMSIG(status)
            } else {
                libc::SIGKILL
            }
        };
        std::process::exit(code);
    }

    pub fn confine(spec: &LaunchSpec) -> Result<(String, Vec<String>), Outcome> {
        if spec.seatbelt_profile.is_some() {
            return Err(failure(
                EXIT_USAGE,
                "--seatbelt-profile is macOS only",
                "usage.invalid_argument",
            ));
        }
        // SAFETY: prctl(PR_SET_NO_NEW_PRIVS): required before an unprivileged process confines itself,
        // and it stops setuid programs from gaining privileges inside the sandbox.
        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err(unavailable("no_new_privs"));
        }
        // SAFETY: prctl(PR_SET_PDEATHSIG): if the Sentinel that started this process dies, the process is
        // killed rather than left running unsupervised. A parent that died before this call is caught by
        // checking it is still the one we started under.
        let parent = unsafe { libc::getppid() };
        // SAFETY: prctl with integer arguments only; its result is checked.
        let signalled = unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) };
        // SAFETY: getppid takes no arguments and cannot fail.
        let now = unsafe { libc::getppid() };
        if signalled != 0 || now != parent || parent == 1 {
            return Err(unavailable("parent-death signal"));
        }
        fork_keeper(spec, spec.allow_connect)?;
        Ok((spec.program.clone(), spec.args.clone()))
    }

    pub fn syscall_numbers() -> Vec<(&'static str, i64)> {
        #[allow(unused_mut)]
        let mut v: Vec<(&'static str, i64)> = vec![
            ("socket", libc::SYS_socket),
            ("connect", libc::SYS_connect),
            ("socketpair", libc::SYS_socketpair),
            ("sendto", libc::SYS_sendto),
            ("sendmsg", libc::SYS_sendmsg),
            ("sendmmsg", libc::SYS_sendmmsg),
            ("bind", libc::SYS_bind),
            ("listen", libc::SYS_listen),
            ("accept", libc::SYS_accept),
            ("accept4", libc::SYS_accept4),
            ("ptrace", libc::SYS_ptrace),
            ("syslog", libc::SYS_syslog),
            ("pivot_root", libc::SYS_pivot_root),
            ("chroot", libc::SYS_chroot),
            ("acct", libc::SYS_acct),
            ("settimeofday", libc::SYS_settimeofday),
            ("mount", libc::SYS_mount),
            ("umount2", libc::SYS_umount2),
            ("swapon", libc::SYS_swapon),
            ("swapoff", libc::SYS_swapoff),
            ("reboot", libc::SYS_reboot),
            ("init_module", libc::SYS_init_module),
            ("delete_module", libc::SYS_delete_module),
            ("quotactl", libc::SYS_quotactl),
            ("lookup_dcookie", libc::SYS_lookup_dcookie),
            ("clock_settime", libc::SYS_clock_settime),
            ("kexec_load", libc::SYS_kexec_load),
            ("add_key", libc::SYS_add_key),
            ("request_key", libc::SYS_request_key),
            ("keyctl", libc::SYS_keyctl),
            ("unshare", libc::SYS_unshare),
            ("perf_event_open", libc::SYS_perf_event_open),
            ("fanotify_init", libc::SYS_fanotify_init),
            ("name_to_handle_at", libc::SYS_name_to_handle_at),
            ("open_by_handle_at", libc::SYS_open_by_handle_at),
            ("setns", libc::SYS_setns),
            ("process_vm_readv", libc::SYS_process_vm_readv),
            ("process_vm_writev", libc::SYS_process_vm_writev),
            ("finit_module", libc::SYS_finit_module),
            ("memfd_create", libc::SYS_memfd_create),
            ("kexec_file_load", libc::SYS_kexec_file_load),
            ("bpf", libc::SYS_bpf),
            ("execveat", libc::SYS_execveat),
            ("userfaultfd", libc::SYS_userfaultfd),
            ("io_uring_setup", libc::SYS_io_uring_setup),
            ("io_uring_enter", libc::SYS_io_uring_enter),
            ("io_uring_register", libc::SYS_io_uring_register),
            ("open_tree", libc::SYS_open_tree),
            ("move_mount", libc::SYS_move_mount),
            ("fsopen", libc::SYS_fsopen),
            ("fsconfig", libc::SYS_fsconfig),
            ("fsmount", libc::SYS_fsmount),
            ("fspick", libc::SYS_fspick),
            ("pidfd_getfd", libc::SYS_pidfd_getfd),
            ("mount_setattr", libc::SYS_mount_setattr),
            ("clone", libc::SYS_clone),
            ("clone3", libc::SYS_clone3),
            ("ioctl", libc::SYS_ioctl),
            ("prlimit64", libc::SYS_prlimit64),
            ("setpriority", libc::SYS_setpriority),
            ("sched_setparam", libc::SYS_sched_setparam),
            ("sched_setscheduler", libc::SYS_sched_setscheduler),
            ("sched_setattr", libc::SYS_sched_setattr),
            ("ioprio_set", libc::SYS_ioprio_set),
            ("shmget", libc::SYS_shmget),
            ("shmat", libc::SYS_shmat),
            ("shmctl", libc::SYS_shmctl),
            ("shmdt", libc::SYS_shmdt),
            ("semget", libc::SYS_semget),
            ("semop", libc::SYS_semop),
            ("semctl", libc::SYS_semctl),
            ("semtimedop", libc::SYS_semtimedop),
            ("msgget", libc::SYS_msgget),
            ("msgsnd", libc::SYS_msgsnd),
            ("msgrcv", libc::SYS_msgrcv),
            ("msgctl", libc::SYS_msgctl),
            ("fchownat", libc::SYS_fchownat),
            ("fchown", libc::SYS_fchown),
            ("setxattr", libc::SYS_setxattr),
            ("lsetxattr", libc::SYS_lsetxattr),
            ("fsetxattr", libc::SYS_fsetxattr),
            ("removexattr", libc::SYS_removexattr),
            ("lremovexattr", libc::SYS_lremovexattr),
            ("fremovexattr", libc::SYS_fremovexattr),
        ];
        #[cfg(target_arch = "x86_64")]
        v.extend([
            ("chown", libc::SYS_chown),
            ("lchown", libc::SYS_lchown),
            ("uselib", libc::SYS_uselib),
            ("_sysctl", libc::SYS__sysctl),
            ("iopl", libc::SYS_iopl),
            ("ioperm", libc::SYS_ioperm),
        ]);
        v
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn maps_each_access_class_to_its_rights() {
            assert_eq!(rights(Access::Read), 0b1101);
            assert_eq!(rights(Access::List), READ_DIR);
            assert_eq!(rights(Access::ListCreate), READ_DIR | MAKE_REG | MAKE_DIR);
            assert_eq!(
                rights(Access::Device),
                READ_FILE | WRITE_FILE | TRUNCATE | IOCTL_DEV
            );
            let write = rights(Access::Write);
            assert_eq!(write & (MAKE_CHAR | MAKE_BLOCK), 0);
            assert_eq!(write | MAKE_CHAR | MAKE_BLOCK, ALL_FS);
            assert_eq!(std::mem::size_of::<PathBeneathAttr>(), 12);
            assert_eq!(std::mem::size_of::<RulesetAttr>(), 24);
        }
    }
}
