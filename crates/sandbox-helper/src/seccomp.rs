//! The seccomp-BPF program (ADR 0007). Pure: it builds instructions, it installs nothing, so it is unit
//! tested on every platform; `sys` installs it on Linux.
//!
//! The policy: refuse every new socket and every `connect`, so the only way out is a descriptor the
//! Sentinel hands in (the gateway); allow `socketpair` for local stream Unix pairs only (a datagram
//! socket could `sendto` a path); refuse tracing, other processes' memory, namespaces, mounts, kernel
//! keys, BPF, io_uring (which would bypass the rest), System V IPC, changing owners or extended
//! attributes (Landlock does not mediate them; founder ruling, decision log §45), executing from memory,
//! and typing into the human's terminal; limits, priorities and scheduling may be changed for the caller only. Refusals return `EPERM`, so programs
//! fail cleanly; a foreign architecture or the x32 ABI kills the process.

/// A classic BPF instruction (`struct sock_filter`), laid out exactly as the kernel reads it.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Insn {
    pub code: u16,
    pub jt: u8,
    pub jf: u8,
    pub k: u32,
}

const LD_W_ABS: u16 = 0x20;
const JEQ_K: u16 = 0x15;
const JGE_K: u16 = 0x35;
const JSET_K: u16 = 0x45;
const RET_K: u16 = 0x06;
const AND_K: u16 = 0x54;

pub const RET_KILL_PROCESS: u32 = 0x8000_0000;
pub const RET_ALLOW: u32 = 0x7fff_0000;
/// Hand the call to the supervisor holding the filter's listener (SECCOMP_RET_USER_NOTIF).
pub const RET_USER_NOTIF: u32 = 0x7fc0_0000;
const RET_ERRNO: u32 = 0x0005_0000;
pub const EPERM: u32 = 1;
pub const ENOSYS: u32 = 38;

/// Offsets into `struct seccomp_data`: the syscall number, the audit architecture, then six 64-bit
/// arguments. Arguments are compared on their low 32 bits, which is all the kernel reads for the
/// `int` and `unsigned int` parameters checked here.
const NR: u32 = 0;
const ARCH: u32 = 4;
const fn arg(n: u32) -> u32 {
    16 + 8 * n
}

const AF_UNIX: u32 = 1;
const AF_INET: u32 = 2;
/// MSG_FASTOPEN: sendto and sendmsg with it connect a TCP socket without calling connect.
const MSG_FASTOPEN: u32 = 0x2000_0000;
const IPPROTO_TCP: u32 = 6;
const SOCK_STREAM: u32 = 1;
const SOCK_SEQPACKET: u32 = 5;
/// The socket type, without SOCK_NONBLOCK and SOCK_CLOEXEC.
const SOCK_TYPE_MASK: u32 = 0xf;
/// CLONE_NEWNS | NEWCGROUP | NEWUTS | NEWIPC | NEWUSER | NEWPID | NEWNET. (NEWTIME is only valid for
/// unshare and clone3, both refused.)
const CLONE_NAMESPACES: u32 =
    0x0002_0000 | 0x0200_0000 | 0x0400_0000 | 0x0800_0000 | 0x1000_0000 | 0x2000_0000 | 0x4000_0000;
const TIOCSTI: u32 = 0x5412;
const TIOCLINUX: u32 = 0x541c;
const X32_BIT: u32 = 0x4000_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arch {
    X86_64,
    Aarch64,
}

/// The system call numbers the program refers to, per architecture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Table {
    pub audit_arch: u32,
    /// Refused outright with EPERM.
    pub denied: Vec<(&'static str, u32)>,
    pub socketpair: u32,
    /// Allowed only on the caller itself: (name, number, argument holding the process id, which must be 0).
    pub self_only: Vec<(&'static str, u32, u32)>,
    pub clone: u32,
    pub clone3: u32,
    pub ioctl: u32,
    pub socket: u32,
    pub connect: u32,
    pub sendto: u32,
    pub sendmsg: u32,
    pub sendmmsg: u32,
}

/// Numbers shared by the generic table (asm-generic/unistd.h) and x86_64.
/// The extended-attribute calls added in Linux 6.13. They are newer than the `libc` crate's constants,
/// so the per-platform check below cannot cover them; the numbers are the same on every architecture.
pub const NEWER_THAN_LIBC: [&str; 2] = ["setxattrat", "removexattrat"];

const COMMON: [(&str, u32); 13] = [
    ("io_uring_setup", 425),
    ("io_uring_enter", 426),
    ("io_uring_register", 427),
    ("open_tree", 428),
    ("move_mount", 429),
    ("fsopen", 430),
    ("fsconfig", 431),
    ("fsmount", 432),
    ("fspick", 433),
    ("pidfd_getfd", 438),
    ("mount_setattr", 442),
    ("setxattrat", 463),
    ("removexattrat", 466),
];

const X86_64_DENIED: [(&str, u32); 66] = [
    // Listening for connections from outside.
    ("accept", 43),
    ("bind", 49),
    ("listen", 50),
    ("accept4", 288),
    ("socket", 41),
    ("connect", 42),
    ("ptrace", 101),
    ("syslog", 103),
    ("uselib", 134),
    ("pivot_root", 155),
    ("_sysctl", 156),
    ("chroot", 161),
    ("acct", 163),
    ("settimeofday", 164),
    ("mount", 165),
    ("umount2", 166),
    ("swapon", 167),
    ("swapoff", 168),
    ("reboot", 169),
    ("iopl", 172),
    ("ioperm", 173),
    ("init_module", 175),
    ("delete_module", 176),
    ("quotactl", 179),
    ("lookup_dcookie", 212),
    ("clock_settime", 227),
    ("kexec_load", 246),
    ("add_key", 248),
    ("request_key", 249),
    ("keyctl", 250),
    ("unshare", 272),
    ("perf_event_open", 298),
    ("fanotify_init", 300),
    ("name_to_handle_at", 303),
    ("open_by_handle_at", 304),
    ("setns", 308),
    ("process_vm_readv", 310),
    ("process_vm_writev", 311),
    ("finit_module", 313),
    ("memfd_create", 319),
    ("kexec_file_load", 320),
    ("bpf", 321),
    ("execveat", 322),
    ("userfaultfd", 323),
    ("shmget", 29),
    ("shmat", 30),
    ("shmctl", 31),
    ("semget", 64),
    ("semop", 65),
    ("semctl", 66),
    ("shmdt", 67),
    ("msgget", 68),
    ("msgsnd", 69),
    ("msgrcv", 70),
    ("msgctl", 71),
    ("semtimedop", 220),
    ("chown", 92),
    ("fchown", 93),
    ("lchown", 94),
    ("setxattr", 188),
    ("lsetxattr", 189),
    ("fsetxattr", 190),
    ("removexattr", 197),
    ("lremovexattr", 198),
    ("fremovexattr", 199),
    ("fchownat", 260),
];

const X86_64_SELF_ONLY: [(&str, u32, u32); 6] = [
    ("setpriority", 141, 1),
    ("sched_setparam", 142, 0),
    ("sched_setscheduler", 144, 0),
    ("ioprio_set", 251, 1),
    ("prlimit64", 302, 0),
    ("sched_setattr", 314, 0),
];

const AARCH64_DENIED: [(&str, u32); 60] = [
    ("bind", 200),
    ("listen", 201),
    ("accept", 202),
    ("accept4", 242),
    ("lookup_dcookie", 18),
    ("umount2", 39),
    ("mount", 40),
    ("pivot_root", 41),
    ("chroot", 51),
    ("quotactl", 60),
    ("acct", 89),
    ("unshare", 97),
    ("kexec_load", 104),
    ("init_module", 105),
    ("delete_module", 106),
    ("clock_settime", 112),
    ("syslog", 116),
    ("ptrace", 117),
    ("reboot", 142),
    ("settimeofday", 170),
    ("socket", 198),
    ("connect", 203),
    ("add_key", 217),
    ("request_key", 218),
    ("keyctl", 219),
    ("swapon", 224),
    ("swapoff", 225),
    ("perf_event_open", 241),
    ("fanotify_init", 262),
    ("name_to_handle_at", 264),
    ("open_by_handle_at", 265),
    ("setns", 268),
    ("process_vm_readv", 270),
    ("process_vm_writev", 271),
    ("finit_module", 273),
    ("memfd_create", 279),
    ("bpf", 280),
    ("execveat", 281),
    ("userfaultfd", 282),
    ("kexec_file_load", 294),
    ("msgget", 186),
    ("msgctl", 187),
    ("msgrcv", 188),
    ("msgsnd", 189),
    ("semget", 190),
    ("semctl", 191),
    ("semtimedop", 192),
    ("semop", 193),
    ("shmget", 194),
    ("shmctl", 195),
    ("shmat", 196),
    ("shmdt", 197),
    ("setxattr", 5),
    ("lsetxattr", 6),
    ("fsetxattr", 7),
    ("removexattr", 14),
    ("lremovexattr", 15),
    ("fremovexattr", 16),
    ("fchownat", 54),
    ("fchown", 55),
];

const AARCH64_SELF_ONLY: [(&str, u32, u32); 6] = [
    ("ioprio_set", 30, 1),
    ("sched_setparam", 118, 0),
    ("sched_setscheduler", 119, 0),
    ("setpriority", 140, 1),
    ("prlimit64", 261, 0),
    ("sched_setattr", 274, 0),
];

impl Arch {
    pub fn table(self) -> Table {
        let (socket, connect, sendto, sendmsg, sendmmsg) = match self {
            Self::X86_64 => (41, 42, 44, 46, 307),
            Self::Aarch64 => (198, 203, 206, 211, 269),
        };
        #[allow(clippy::type_complexity)]
        let (audit_arch, specific, self_only, socketpair, clone, ioctl): (
            u32,
            &[(&'static str, u32)],
            &[(&'static str, u32, u32)],
            u32,
            u32,
            u32,
        ) = match self {
            Self::X86_64 => (0xc000_003e, &X86_64_DENIED, &X86_64_SELF_ONLY, 53, 56, 16),
            Self::Aarch64 => (
                0xc000_00b7,
                &AARCH64_DENIED,
                &AARCH64_SELF_ONLY,
                199,
                220,
                29,
            ),
        };
        let mut denied: Vec<(&'static str, u32)> =
            specific.iter().chain(COMMON.iter()).copied().collect();
        denied.sort_by_key(|(_, nr)| *nr);
        Table {
            audit_arch,
            denied,
            socketpair,
            self_only: self_only.to_vec(),
            clone,
            clone3: 435,
            ioctl,
            socket,
            connect,
            sendto,
            sendmsg,
            sendmmsg,
        }
    }
}

const fn ld(offset: u32) -> Insn {
    Insn {
        code: LD_W_ABS,
        jt: 0,
        jf: 0,
        k: offset,
    }
}
const fn ret(value: u32) -> Insn {
    Insn {
        code: RET_K,
        jt: 0,
        jf: 0,
        k: value,
    }
}
const fn jeq(value: u32, jt: u8, jf: u8) -> Insn {
    Insn {
        code: JEQ_K,
        jt,
        jf,
        k: value,
    }
}
const fn errno(e: u32) -> u32 {
    RET_ERRNO | e
}

/// Builds the whole program for one architecture, with no way out but descriptors passed in.
pub fn program(arch: Arch) -> Vec<Insn> {
    program_with(arch, false)
}

/// Builds the program. With `supervised`, outbound connections are possible but never direct: the agent
/// may create IPv4 stream sockets, every `connect` is handed to the supervisor (which allows only the
/// relay's loopback address and makes the connection itself), and TCP Fast Open, which would connect
/// without `connect`, is refused.
pub fn program_with(arch: Arch, supervised: bool) -> Vec<Insn> {
    let t = arch.table();
    let mut p = vec![
        ld(ARCH),
        jeq(t.audit_arch, 1, 0),
        ret(RET_KILL_PROCESS),
        ld(NR),
    ];
    if arch == Arch::X86_64 {
        // The x32 ABI reuses the x86_64 audit architecture with this bit set in the number.
        p.extend([
            Insn {
                code: JGE_K,
                jt: 0,
                jf: 1,
                k: X32_BIT,
            },
            ret(RET_KILL_PROCESS),
        ]);
    }
    for (_, nr) in &t.denied {
        if supervised && (*nr == t.socket || *nr == t.connect) {
            continue;
        }
        p.extend([jeq(*nr, 0, 1), ret(errno(EPERM))]);
    }
    if supervised {
        // socket: IPv4 stream only, with the default protocol or TCP (never MPTCP or SCTP).
        p.extend([
            jeq(t.socket, 0, 10),
            ld(arg(0)),
            jeq(AF_INET, 0, 7),
            ld(arg(1)),
            Insn {
                code: AND_K,
                jt: 0,
                jf: 0,
                k: SOCK_TYPE_MASK,
            },
            jeq(SOCK_STREAM, 0, 4),
            ld(arg(2)),
            jeq(0, 1, 0),
            jeq(IPPROTO_TCP, 0, 1),
            ret(RET_ALLOW),
            ret(errno(EPERM)),
        ]);
        // connect: always the supervisor's decision.
        p.extend([jeq(t.connect, 0, 1), ret(RET_USER_NOTIF)]);
        // sendto and sendmmsg (flags in argument 3) and sendmsg (flags in argument 2): never MSG_FASTOPEN.
        for (nr, flags) in [(t.sendto, 3), (t.sendmsg, 2), (t.sendmmsg, 3)] {
            p.extend([
                jeq(nr, 0, 4),
                ld(arg(flags)),
                Insn {
                    code: JSET_K,
                    jt: 1,
                    jf: 0,
                    k: MSG_FASTOPEN,
                },
                ret(RET_ALLOW),
                ret(errno(EPERM)),
            ]);
        }
    }
    // clone3 passes its flags in memory, which seccomp cannot read: report it missing, and the C
    // library falls back to clone, whose flags are checked below.
    p.extend([jeq(t.clone3, 0, 1), ret(errno(ENOSYS))]);
    // socketpair: Unix stream or sequenced-packet pairs only.
    p.extend([
        jeq(t.socketpair, 0, 8),
        ld(arg(0)),
        jeq(AF_UNIX, 0, 5),
        ld(arg(1)),
        Insn {
            code: AND_K,
            jt: 0,
            jf: 0,
            k: SOCK_TYPE_MASK,
        },
        jeq(SOCK_STREAM, 1, 0),
        jeq(SOCK_SEQPACKET, 0, 1),
        ret(RET_ALLOW),
        ret(errno(EPERM)),
    ]);
    // Limits, priorities and scheduling: the caller's own only (process id 0), never another process.
    for (_, nr, pid_arg) in &t.self_only {
        p.extend([
            jeq(*nr, 0, 4),
            ld(arg(*pid_arg)),
            jeq(0, 0, 1),
            ret(RET_ALLOW),
            ret(errno(EPERM)),
        ]);
    }
    // clone: no new namespaces.
    p.extend([
        jeq(t.clone, 0, 4),
        ld(arg(0)),
        Insn {
            code: JSET_K,
            jt: 1,
            jf: 0,
            k: CLONE_NAMESPACES,
        },
        ret(RET_ALLOW),
        ret(errno(EPERM)),
    ]);
    // ioctl: never push input into a terminal.
    p.extend([
        jeq(t.ioctl, 0, 4),
        ld(arg(1)),
        jeq(TIOCSTI, 1, 0),
        jeq(TIOCLINUX, 0, 1),
        ret(errno(EPERM)),
    ]);
    p.push(ret(RET_ALLOW));
    p
}

/// A reference interpreter for the instructions `program` emits, used by the tests to show what the
/// program decides for a given call. `args` are the low 32 bits of the six arguments.
pub fn evaluate(program: &[Insn], arch: u32, nr: u32, args: [u32; 6]) -> u32 {
    let mut acc = 0u32;
    let mut pc = 0usize;
    loop {
        let i = program[pc];
        pc += 1;
        match i.code {
            LD_W_ABS => {
                acc = match i.k {
                    NR => nr,
                    ARCH => arch,
                    k => args[((k - 16) / 8) as usize],
                }
            }
            RET_K => return i.k,
            AND_K => acc &= i.k,
            code => {
                let taken = match code {
                    JEQ_K => acc == i.k,
                    JGE_K => acc >= i.k,
                    _ => acc & i.k != 0,
                };
                pc += usize::from(if taken { i.jt } else { i.jf });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ARCHES: [Arch; 2] = [Arch::X86_64, Arch::Aarch64];

    fn decide(arch: Arch, name: &str, args: [u32; 6]) -> u32 {
        let t = arch.table();
        let nr = match name {
            "socketpair" => t.socketpair,
            "clone" => t.clone,
            "clone3" => t.clone3,
            "ioctl" => t.ioctl,
            "other" => 63, // referred to by neither program
            _ => t
                .denied
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, nr)| *nr)
                .unwrap(),
        };
        evaluate(&program(arch), t.audit_arch, nr, args)
    }

    #[test]
    fn refuses_every_listed_call_with_eperm_on_both_architectures() {
        for arch in ARCHES {
            for (name, _) in arch.table().denied {
                assert_eq!(decide(arch, name, [0; 6]), errno(EPERM), "{arch:?} {name}");
            }
        }
    }

    #[test]
    fn denies_the_same_calls_on_both_architectures_except_x86_only_ones() {
        let names = |a: Arch| {
            a.table()
                .denied
                .iter()
                .map(|(n, _)| *n)
                .collect::<std::collections::BTreeSet<_>>()
        };
        let x86_only: Vec<_> = names(Arch::X86_64)
            .difference(&names(Arch::Aarch64))
            .copied()
            .collect();
        assert_eq!(
            x86_only,
            ["_sysctl", "chown", "ioperm", "iopl", "lchown", "uselib"]
        );
        assert!(names(Arch::Aarch64).is_subset(&names(Arch::X86_64)));
        for must in [
            "socket",
            "connect",
            "ptrace",
            "process_vm_readv",
            "process_vm_writev",
            "io_uring_setup",
            "userfaultfd",
            "memfd_create",
            "execveat",
            "unshare",
            "setns",
            "mount",
            "bpf",
            "pidfd_getfd",
            "keyctl",
        ] {
            assert!(names(Arch::Aarch64).contains(must), "{must}");
        }
    }

    #[test]
    fn allows_ordinary_calls_and_unix_socketpairs_only() {
        for arch in ARCHES {
            assert_eq!(decide(arch, "other", [0; 6]), RET_ALLOW);
            assert_eq!(
                decide(arch, "socketpair", [AF_UNIX, 1, 0, 0, 0, 0]),
                RET_ALLOW
            );
            assert_eq!(decide(arch, "socketpair", [2, 1, 0, 0, 0, 0]), errno(EPERM));
            // SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, and SOCK_SEQPACKET: allowed.
            assert_eq!(
                decide(arch, "socketpair", [AF_UNIX, 0x0008_0801, 0, 0, 0, 0]),
                RET_ALLOW
            );
            assert_eq!(
                decide(arch, "socketpair", [AF_UNIX, 5, 0, 0, 0, 0]),
                RET_ALLOW
            );
            // SOCK_DGRAM and SOCK_RAW: a datagram socket could sendto a path outside.
            assert_eq!(
                decide(arch, "socketpair", [AF_UNIX, 2, 0, 0, 0, 0]),
                errno(EPERM)
            );
            assert_eq!(
                decide(arch, "socketpair", [AF_UNIX, 0x0008_0002, 0, 0, 0, 0]),
                errno(EPERM)
            );
            assert_eq!(
                decide(arch, "socketpair", [AF_UNIX, 3, 0, 0, 0, 0]),
                errno(EPERM)
            );
            assert_eq!(decide(arch, "clone3", [0; 6]), errno(ENOSYS));
        }
    }

    #[test]
    fn changes_limits_priorities_and_scheduling_of_the_caller_only() {
        for arch in ARCHES {
            for (name, nr, pid_arg) in arch.table().self_only {
                let t = arch.table();
                let mut args = [0u32; 6];
                assert_eq!(
                    evaluate(&program(arch), t.audit_arch, nr, args),
                    RET_ALLOW,
                    "{arch:?} {name} on itself"
                );
                args[pid_arg as usize] = 4242;
                assert_eq!(
                    evaluate(&program(arch), t.audit_arch, nr, args),
                    errno(EPERM),
                    "{arch:?} {name} on another process"
                );
            }
        }
    }

    #[test]
    fn refuses_changing_owners_and_extended_attributes_but_not_modes() {
        for arch in ARCHES {
            for name in [
                "fchownat",
                "fchown",
                "setxattr",
                "lsetxattr",
                "fsetxattr",
                "removexattr",
                "lremovexattr",
                "fremovexattr",
                "setxattrat",
                "removexattrat",
            ] {
                assert_eq!(decide(arch, name, [0; 6]), errno(EPERM), "{arch:?} {name}");
            }
            assert!(
                !arch.table().denied.iter().any(|(n, _)| n.contains("chmod")),
                "chmod stays allowed: tools need chmod +x"
            );
        }
    }

    #[test]
    fn supervised_mode_allows_ipv4_stream_sockets_and_hands_every_connect_to_the_supervisor() {
        for arch in ARCHES {
            let t = arch.table();
            let p = program_with(arch, true);
            let call = |nr: u32, args: [u32; 6]| evaluate(&p, t.audit_arch, nr, args);
            assert_eq!(
                call(t.socket, [AF_INET, SOCK_STREAM, 0, 0, 0, 0]),
                RET_ALLOW
            );
            assert_eq!(
                call(t.socket, [AF_INET, 0x0008_0801, 0, 0, 0, 0]),
                RET_ALLOW
            ); // with CLOEXEC | NONBLOCK
            for (family, kind) in [
                (10, SOCK_STREAM),
                (AF_UNIX, SOCK_STREAM),
                (AF_INET, 2),
                (AF_INET, 3),
                (16, 3),
            ] {
                assert_eq!(
                    call(t.socket, [family, kind, 0, 0, 0, 0]),
                    errno(EPERM),
                    "{arch:?} socket({family}, {kind})"
                );
            }
            assert_eq!(call(t.connect, [3, 0, 16, 0, 0, 0]), RET_USER_NOTIF);
            assert_eq!(call(t.sendto, [3, 0, 10, 0, 0, 0]), RET_ALLOW);
            assert_eq!(call(t.sendto, [3, 0, 10, MSG_FASTOPEN, 0, 0]), errno(EPERM));
            assert_eq!(call(t.sendmsg, [3, 0, 0, 0, 0, 0]), RET_ALLOW);
            assert_eq!(
                call(t.sendmsg, [3, 0, MSG_FASTOPEN | 0x40, 0, 0, 0]),
                errno(EPERM)
            );
            assert_eq!(call(t.sendmmsg, [3, 0, 1, 0, 0, 0]), RET_ALLOW);
            assert_eq!(
                call(t.sendmmsg, [3, 0, 1, MSG_FASTOPEN, 0, 0]),
                errno(EPERM)
            );
            assert_eq!(
                call(t.socket, [AF_INET, SOCK_STREAM, IPPROTO_TCP, 0, 0, 0]),
                RET_ALLOW
            );
            for protocol in [132, 262] {
                assert_eq!(
                    call(t.socket, [AF_INET, SOCK_STREAM, protocol, 0, 0, 0]),
                    errno(EPERM),
                    "{arch:?} protocol {protocol}"
                );
            }
            for name in ["bind", "listen", "accept", "accept4"] {
                let nr = t.denied.iter().find(|(n, _)| *n == name).map(|(_, nr)| *nr);
                assert_eq!(
                    nr.map(|nr| call(nr, [3, 0, 0, 0, 0, 0])),
                    Some(errno(EPERM)),
                    "{arch:?} {name}"
                );
            }
            // Everything else is decided exactly as without supervision.
            assert_eq!(call(63, [0; 6]), RET_ALLOW);
            for (name, nr) in &t.denied {
                if *nr != t.socket && *nr != t.connect {
                    assert_eq!(call(*nr, [0; 6]), errno(EPERM), "{arch:?} {name}");
                }
            }
            // And without supervision, sockets and connect stay refused outright.
            let plain = program(arch);
            assert_eq!(
                evaluate(
                    &plain,
                    t.audit_arch,
                    t.socket,
                    [AF_INET, SOCK_STREAM, 0, 0, 0, 0]
                ),
                errno(EPERM)
            );
            assert_eq!(
                evaluate(&plain, t.audit_arch, t.connect, [0; 6]),
                errno(EPERM)
            );
            assert!(p.len() < 256);
            for (pc, i) in p.iter().enumerate() {
                if i.code != LD_W_ABS && i.code != RET_K && i.code != AND_K {
                    assert!(
                        pc + 1 + usize::from(i.jt.max(i.jf)) < p.len(),
                        "{arch:?} jump at {pc}"
                    );
                }
            }
        }
    }

    #[test]
    fn refuses_system_v_ipc() {
        for arch in ARCHES {
            for name in [
                "shmget",
                "shmat",
                "shmctl",
                "shmdt",
                "semget",
                "semop",
                "semctl",
                "semtimedop",
                "msgget",
                "msgsnd",
                "msgrcv",
                "msgctl",
            ] {
                assert_eq!(decide(arch, name, [0; 6]), errno(EPERM), "{arch:?} {name}");
            }
        }
    }

    #[test]
    fn allows_threads_and_forks_but_no_namespace() {
        for arch in ARCHES {
            assert_eq!(
                decide(arch, "clone", [0x003d_0f00, 0, 0, 0, 0, 0]),
                RET_ALLOW
            ); // pthread_create's flags
            assert_eq!(
                decide(arch, "clone", [0x0120_0011, 0, 0, 0, 0, 0]),
                RET_ALLOW
            ); // fork's flags
            for bit in [
                0x0002_0000,
                0x0200_0000,
                0x0400_0000,
                0x0800_0000,
                0x1000_0000,
                0x2000_0000,
                0x4000_0000,
            ] {
                assert_eq!(
                    decide(arch, "clone", [bit | 0x11, 0, 0, 0, 0, 0]),
                    errno(EPERM),
                    "{arch:?} {bit:#x}"
                );
            }
        }
    }

    #[test]
    fn refuses_terminal_injection_and_allows_other_ioctls() {
        for arch in ARCHES {
            assert_eq!(
                decide(arch, "ioctl", [0, TIOCSTI, 0, 0, 0, 0]),
                errno(EPERM)
            );
            assert_eq!(
                decide(arch, "ioctl", [0, TIOCLINUX, 0, 0, 0, 0]),
                errno(EPERM)
            );
            assert_eq!(decide(arch, "ioctl", [0, 0x5401, 0, 0, 0, 0]), RET_ALLOW); // TCGETS
        }
    }

    #[test]
    fn kills_a_foreign_architecture_and_the_x32_abi() {
        let x86 = program(Arch::X86_64);
        let x86_arch = Arch::X86_64.table().audit_arch;
        assert_eq!(evaluate(&x86, 0x4000_0003, 63, [0; 6]), RET_KILL_PROCESS); // i386
        assert_eq!(
            evaluate(&x86, x86_arch, X32_BIT | 41, [0; 6]),
            RET_KILL_PROCESS
        );
        assert_eq!(evaluate(&x86, x86_arch, X32_BIT - 1, [0; 6]), RET_ALLOW);
        let arm = program(Arch::Aarch64);
        assert_eq!(evaluate(&arm, x86_arch, 63, [0; 6]), RET_KILL_PROCESS);
        // On aarch64 a number with the x32 bit set is simply unknown to the kernel; it is not special.
        assert_eq!(
            evaluate(&arm, Arch::Aarch64.table().audit_arch, X32_BIT, [0; 6]),
            RET_ALLOW
        );
    }

    #[test]
    fn lays_instructions_out_as_the_kernel_reads_them() {
        assert_eq!(std::mem::size_of::<Insn>(), 8);
        assert_eq!(std::mem::offset_of!(Insn, code), 0);
        assert_eq!(std::mem::offset_of!(Insn, jt), 2);
        assert_eq!(std::mem::offset_of!(Insn, jf), 3);
        assert_eq!(std::mem::offset_of!(Insn, k), 4);
    }

    #[test]
    fn keeps_every_jump_inside_the_program() {
        for arch in ARCHES {
            let p = program(arch);
            assert!(p.len() < 256, "classic BPF jumps are one byte");
            assert_eq!(p.last().map(|i| i.k), Some(RET_ALLOW));
            for (pc, i) in p.iter().enumerate() {
                if i.code != LD_W_ABS && i.code != RET_K && i.code != AND_K {
                    assert!(
                        pc + 1 + usize::from(i.jt.max(i.jf)) < p.len(),
                        "{arch:?} jump at {pc}"
                    );
                }
            }
        }
    }

    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    #[test]
    fn matches_the_system_call_numbers_of_this_platform() {
        let arch = if cfg!(target_arch = "x86_64") {
            Arch::X86_64
        } else {
            Arch::Aarch64
        };
        let t = arch.table();
        let known = crate::sys::syscall_numbers();
        let self_only: Vec<(&str, u32)> = t.self_only.iter().map(|(n, nr, _)| (*n, *nr)).collect();
        let checked = [
            ("sendto", t.sendto),
            ("sendmsg", t.sendmsg),
            ("sendmmsg", t.sendmmsg),
            ("socketpair", t.socketpair),
            ("clone", t.clone),
            ("clone3", t.clone3),
            ("ioctl", t.ioctl),
        ];
        for (name, nr) in t
            .denied
            .iter()
            .filter(|(n, _)| !NEWER_THAN_LIBC.contains(n))
            .chain(checked.iter())
            .chain(self_only.iter())
        {
            assert_eq!(
                known.iter().find(|(n, _)| n == name).map(|(_, v)| *v),
                Some(i64::from(*nr)),
                "{name}"
            );
        }
    }
}
