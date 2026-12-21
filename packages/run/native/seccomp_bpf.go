package main

const (
	bpfLD   = 0x00
	bpfALU  = 0x04
	bpfJMP  = 0x05
	bpfRET  = 0x06
	bpfW    = 0x00
	bpfABS  = 0x20
	bpfAND  = 0x50
	bpfJEQ  = 0x10
	bpfJSET = 0x40
	bpfK    = 0x00

	seccompRetKillProcess = 0x80000000
	seccompRetErrno       = 0x00050000
	seccompRetAllow       = 0x7fff0000
	seccompErrnoEperm     = 1
	seccompRetEperm       = seccompRetErrno | seccompErrnoEperm

	protExec = 0x4

	// Thread-only clone flags required for Go/glibc threads:
	// CLONE_VM (0x100) | CLONE_SIGHAND (0x800) | CLONE_THREAD (0x10000).
	// Requiring all three prevents forking a separate process (new TGID) that
	// could outlive SIGKILL / PR_SET_PDEATHSIG termination.
	cloneThreadFlagsRequired = 0x00010900
	// All Linux CLONE_NEW* namespace creation flags (NEWNS, NEWCGROUP, NEWUTS,
	// NEWIPC, NEWUSER, NEWPID, NEWNET, NEWTIME).
	cloneNamespaceFlags = 0x7e020080

	auditArchX8664   = 0xc000003e // AUDIT_ARCH_X86_64
	auditArchAArch64 = 0xc00000b7 // AUDIT_ARCH_AARCH64
	x32SyscallBit    = 0x40000000 // __X32_SYSCALL_BIT on x86_64
)

// Explicit Linux amd64 syscall numbers, cross-checked at compile time against
// Go's syscall.SYS_* constants in seccomp_linux_amd64.go.
const (
	amd64SysRead             = 0
	amd64SysWrite            = 1
	amd64SysClose            = 3
	amd64SysFstat            = 5
	amd64SysMmap             = 9
	amd64SysMprotect         = 10
	amd64SysMunmap           = 11
	amd64SysBrk              = 12
	amd64SysRtSigaction      = 13
	amd64SysRtSigprocmask    = 14
	amd64SysRtSigreturn      = 15
	amd64SysSchedYield       = 24
	amd64SysMincore          = 27
	amd64SysMadvise          = 28
	amd64SysNanosleep        = 35
	amd64SysGetpid           = 39
	amd64SysClone            = 56
	amd64SysExit             = 60
	amd64SysFcntl            = 72
	amd64SysGettimeofday     = 96
	amd64SysSigaltstack      = 131
	amd64SysArchPrctl        = 158
	amd64SysGettid           = 186
	amd64SysTkill            = 200
	amd64SysFutex            = 202
	amd64SysSchedGetaffinity = 204
	amd64SysRestartSyscall   = 219
	amd64SysClockGettime     = 228
	amd64SysClockNanosleep   = 230
	amd64SysExitGroup        = 231
	amd64SysEpollWait        = 232
	amd64SysEpollCtl         = 233
	amd64SysTgkill           = 234
	amd64SysPpoll            = 271
	amd64SysSetRobustList    = 273
	amd64SysEpollPwait       = 281
	amd64SysEventfd2         = 290
	amd64SysEpollCreate1     = 291
	amd64SysPipe2            = 293
	amd64SysGetrandom        = 318
)

// Explicit Linux arm64 syscall numbers, cross-checked at compile time against
// Go's syscall.SYS_* constants in seccomp_linux_arm64.go.
const (
	arm64SysEventfd2         = 19
	arm64SysEpollCreate1     = 20
	arm64SysEpollCtl         = 21
	arm64SysEpollPwait       = 22
	arm64SysFcntl            = 25
	arm64SysClose            = 57
	arm64SysPipe2            = 59
	arm64SysRead             = 63
	arm64SysWrite            = 64
	arm64SysPpoll            = 73
	arm64SysFstat            = 80
	arm64SysExit             = 93
	arm64SysExitGroup        = 94
	arm64SysFutex            = 98
	arm64SysSetRobustList    = 99
	arm64SysNanosleep        = 101
	arm64SysClockGettime     = 113
	arm64SysClockNanosleep   = 115
	arm64SysSchedGetaffinity = 123
	arm64SysSchedYield       = 124
	arm64SysRestartSyscall   = 128
	arm64SysTkill            = 130
	arm64SysTgkill           = 131
	arm64SysSigaltstack      = 132
	arm64SysRtSigaction      = 134
	arm64SysRtSigprocmask    = 135
	arm64SysRtSigreturn      = 139
	arm64SysGettimeofday     = 169
	arm64SysGetpid           = 172
	arm64SysGettid           = 178
	arm64SysBrk              = 214
	arm64SysMunmap           = 215
	arm64SysClone            = 220
	arm64SysMmap             = 222
	arm64SysMprotect         = 226
	arm64SysMincore          = 232
	arm64SysMadvise          = 233
	arm64SysGetrandom        = 278
)

type sockFilter struct {
	code uint16
	jt   uint8
	jf   uint8
	k    uint32
}

type seccompArchSpec struct {
	name        string
	auditArch   uint32
	sysMmap     uint32
	sysMprotect uint32
	sysTgkill   uint32
	sysClone    uint32
	rejectX32   bool
	allowed     []uint32
	outerDenied []uint32
}

func seccompSpecAMD64() seccompArchSpec {
	return seccompArchSpec{
		name:        "linux/amd64",
		auditArch:   auditArchX8664,
		sysMmap:     amd64SysMmap,
		sysMprotect: amd64SysMprotect,
		sysTgkill:   amd64SysTgkill,
		sysClone:    amd64SysClone,
		rejectX32:   true,
		// Matches OUTER_DENY_SYSCALLS.x64 plus post-execve process/signal controls:
		// fork(57), vfork(58), execve(59), kill(62), rt_sigqueueinfo(129),
		// tkill(200), rt_tgsigqueueinfo(297), execveat(322), pidfd_send_signal(424),
		// clone3(435). tgkill(234) and clone(56) are argument-restricted below.
		outerDenied: []uint32{
			29, 30, 41, 42, 43, 44, 45, 46, 47, 49, 50, 53, 54, 55, 57, 58, 59, 62,
			64, 68, 101, 103, 129, 155, 161, 165, 166, 167, 168, 169, 175, 176, 200,
			246, 248, 249, 250, 272, 288, 297, 298, 308, 310, 311, 313, 319, 320,
			321, 322, 323, 424, 425, 426, 427, 435,
		},
		allowed: []uint32{
			// Pipe I/O (no open/openat/creat/socket/execve).
			amd64SysRead,
			amd64SysWrite,
			amd64SysClose,
			amd64SysFstat,
			amd64SysFcntl,
			amd64SysPipe2,
			amd64SysEventfd2,
			amd64SysEpollCreate1,
			amd64SysEpollCtl,
			amd64SysEpollWait,
			amd64SysEpollPwait,
			amd64SysPpoll,
			// Non-executable memory management (mmap/mprotect checked separately).
			amd64SysMunmap,
			amd64SysMadvise,
			amd64SysMincore,
			amd64SysBrk,
			// Go runtime threads, timers, scheduling, and signals
			// (clone and tgkill are argument-restricted separately; tkill is denied).
			amd64SysFutex,
			amd64SysSetRobustList,
			amd64SysSchedYield,
			amd64SysSchedGetaffinity,
			amd64SysNanosleep,
			amd64SysClockNanosleep,
			amd64SysClockGettime,
			amd64SysGettimeofday,
			amd64SysGetpid,
			amd64SysGettid,
			amd64SysRtSigaction,
			amd64SysRtSigprocmask,
			amd64SysRtSigreturn,
			amd64SysSigaltstack,
			amd64SysRestartSyscall,
			amd64SysArchPrctl,
			amd64SysGetrandom,
			amd64SysExit,
			amd64SysExitGroup,
		},
	}
}

func seccompSpecARM64() seccompArchSpec {
	return seccompArchSpec{
		name:        "linux/arm64",
		auditArch:   auditArchAArch64,
		sysMmap:     arm64SysMmap,
		sysMprotect: arm64SysMprotect,
		sysTgkill:   arm64SysTgkill,
		sysClone:    arm64SysClone,
		// Matches OUTER_DENY_SYSCALLS.arm64 plus post-execve process/signal controls:
		// kill(129), tkill(130), rt_sigqueueinfo(138), execve(221),
		// rt_tgsigqueueinfo(240), execveat(281), pidfd_send_signal(424), clone3(435).
		// tgkill(131) and clone(220) are argument-restricted below.
		outerDenied: []uint32{
			39, 40, 41, 51, 97, 104, 105, 106, 116, 117, 129, 130, 138, 142, 186,
			190, 194, 196, 198, 199, 200, 201, 202, 203, 206, 207, 208, 209, 211,
			212, 217, 218, 219, 221, 224, 225, 240, 241, 242, 268, 270, 271, 273,
			279, 280, 281, 282, 294, 424, 425, 426, 427, 435,
		},
		allowed: []uint32{
			// Pipe I/O (no openat/socket/execve).
			arm64SysRead,
			arm64SysWrite,
			arm64SysClose,
			arm64SysFstat,
			arm64SysFcntl,
			arm64SysPipe2,
			arm64SysEventfd2,
			arm64SysEpollCreate1,
			arm64SysEpollCtl,
			arm64SysEpollPwait,
			arm64SysPpoll,
			// Non-executable memory management (mmap/mprotect checked separately).
			arm64SysMunmap,
			arm64SysMadvise,
			arm64SysMincore,
			arm64SysBrk,
			// Go runtime threads, timers, scheduling, and signals
			// (clone and tgkill are argument-restricted separately; tkill is denied).
			arm64SysFutex,
			arm64SysSetRobustList,
			arm64SysSchedYield,
			arm64SysSchedGetaffinity,
			arm64SysNanosleep,
			arm64SysClockNanosleep,
			arm64SysClockGettime,
			arm64SysGettimeofday,
			arm64SysGetpid,
			arm64SysGettid,
			arm64SysRtSigaction,
			arm64SysRtSigprocmask,
			arm64SysRtSigreturn,
			arm64SysSigaltstack,
			arm64SysRestartSyscall,
			arm64SysGetrandom,
			arm64SysExit,
			arm64SysExitGroup,
		},
	}
}

// appendTgkillSelfCheck restricts tgkill(tgid, tid, sig) to args[0] == selfPid
// so a compromised worker without a PID namespace cannot signal the host Node
// process or any other same-UID process.
func appendTgkillSelfCheck(prog []sockFilter, sysTgkill, selfPid uint32) []sockFilter {
	if selfPid == 0 {
		panic("seccomp selfPid must be positive")
	}
	return append(prog,
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 6, k: sysTgkill},
		// args[0] is tgid (little-endian: lo@16, hi@20).
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 20},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 3, k: 0},
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 16},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 1, k: selfPid},
		sockFilter{code: bpfRET | bpfK, k: seccompRetAllow},
		sockFilter{code: bpfRET | bpfK, k: seccompRetEperm},
	)
}

// appendCloneThreadOnlyCheck restricts clone(flags, ...) to in-process thread
// creation (CLONE_VM|CLONE_SIGHAND|CLONE_THREAD set, no CLONE_NEW* flags) so a
// compromised worker cannot fork an orphaned child process to escape SIGKILL.
func appendCloneThreadOnlyCheck(prog []sockFilter, sysClone uint32) []sockFilter {
	return append(prog,
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 8, k: sysClone},
		// args[0] is flags (little-endian: lo@16, hi@20).
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 20},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 5, k: 0},
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 16},
		sockFilter{code: bpfJMP | bpfJSET | bpfK, jt: 3, jf: 0, k: cloneNamespaceFlags},
		sockFilter{code: bpfALU | bpfAND | bpfK, k: cloneThreadFlagsRequired},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 1, k: cloneThreadFlagsRequired},
		sockFilter{code: bpfRET | bpfK, k: seccompRetAllow},
		sockFilter{code: bpfRET | bpfK, k: seccompRetEperm},
	)
}

func buildSeccompProgramForSpec(spec seccompArchSpec, selfPid uint32) []sockFilter {
	allowed := spec.allowed
	if len(allowed) > 250 {
		panic("seccomp allowlist exceeds BPF jump range")
	}
	prog := make([]sockFilter, 0, 32+len(allowed))
	// 1. Validate architecture.
	prog = append(prog,
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 4},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 1, jf: 0, k: spec.auditArch},
		sockFilter{code: bpfRET | bpfK, k: seccompRetKillProcess},
		// 2. Load syscall number.
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 0},
		// 3. Enforce W^X on mmap/mprotect: block PROT_EXEC after AOT code is loaded.
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 1, jf: 0, k: spec.sysMmap},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 6, k: spec.sysMprotect},
		// checkProt (6 instructions): args[2] is prot (little-endian: lo@32, hi@36).
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 36},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 3, k: 0},
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 32},
		sockFilter{code: bpfJMP | bpfJSET | bpfK, jt: 1, jf: 0, k: protExec},
		sockFilter{code: bpfRET | bpfK, k: seccompRetAllow},
		sockFilter{code: bpfRET | bpfK, k: seccompRetEperm},
	)
	// 4. Restrict tgkill to our own PID and clone to in-process thread creation.
	prog = appendTgkillSelfCheck(prog, spec.sysTgkill, selfPid)
	prog = appendCloneThreadOnlyCheck(prog, spec.sysClone)
	// 5. Strict allowlist of steady-state Go runtime and pipe I/O syscalls.
	n := len(allowed)
	for i, nr := range allowed {
		prog = append(prog, sockFilter{
			code: bpfJMP | bpfJEQ | bpfK,
			jt:   uint8(n - i),
			jf:   0,
			k:    nr,
		})
	}
	// Default deny with EPERM so blocked syscalls fail closed and optional
	// Go runtime probes (like rseq/clone3/epoll_pwait2) degrade cleanly.
	prog = append(prog,
		sockFilter{code: bpfRET | bpfK, k: seccompRetEperm},
		sockFilter{code: bpfRET | bpfK, k: seccompRetAllow},
	)
	return prog
}

// buildOuterSeccompProgramForSpec builds the startup denylist installed by
// --jail on Linux environments without Bubblewrap (such as AWS Lambda).
// It blocks networking, execve/execveat, fork/vfork/clone3, kill/tkill,
// cross-PID tgkill, process-forking clone, ptrace, namespaces, mounts, bpf,
// io_uring, memfd_create, keyrings, and x32 syscalls before precompile or
// runtime prewarming; hardenProcess() then stacks the stricter inner
// allowlist + W^X filter on top before any guest JS executes.
func buildOuterSeccompProgramForSpec(spec seccompArchSpec, selfPid uint32) []sockFilter {
	denied := spec.outerDenied
	if len(denied) > 250 {
		panic("outer seccomp denylist exceeds BPF jump range")
	}
	extra := 16
	if spec.rejectX32 {
		extra += 2
	}
	prog := make([]sockFilter, 0, 4+extra+len(denied)+2)
	// 1. Validate architecture, kill on mismatch.
	prog = append(prog,
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 4},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 1, jf: 0, k: spec.auditArch},
		sockFilter{code: bpfRET | bpfK, k: seccompRetKillProcess},
		// 2. Load syscall number.
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 0},
	)
	// 3. On x86_64 kernels with CONFIG_X86_X32_ABI=y, reject bit 30 syscalls.
	if spec.rejectX32 {
		prog = append(prog,
			sockFilter{code: bpfJMP | bpfJSET | bpfK, jt: 0, jf: 1, k: x32SyscallBit},
			sockFilter{code: bpfRET | bpfK, k: seccompRetKillProcess},
		)
	}
	// 4. Restrict tgkill to selfPid and clone to in-process threads even during
	// precompile/prewarm before the inner allowlist is installed.
	prog = appendTgkillSelfCheck(prog, spec.sysTgkill, selfPid)
	prog = appendCloneThreadOnlyCheck(prog, spec.sysClone)
	// 5. Deny dangerous syscalls with EPERM.
	n := len(denied)
	for i, nr := range denied {
		prog = append(prog, sockFilter{
			code: bpfJMP | bpfJEQ | bpfK,
			jt:   uint8(n - i),
			jf:   0,
			k:    nr,
		})
	}
	prog = append(prog,
		sockFilter{code: bpfRET | bpfK, k: seccompRetAllow},
		sockFilter{code: bpfRET | bpfK, k: seccompRetEperm},
	)
	return prog
}
