package main

const (
	bpfLD   = 0x00
	bpfJMP  = 0x05
	bpfRET  = 0x06
	bpfW    = 0x00
	bpfABS  = 0x20
	bpfJEQ  = 0x10
	bpfJSET = 0x40
	bpfK    = 0x00

	seccompRetKillProcess = 0x80000000
	seccompRetErrno       = 0x00050000
	seccompRetAllow       = 0x7fff0000
	seccompErrnoEperm     = 1
	seccompRetEperm       = seccompRetErrno | seccompErrnoEperm

	protExec = 0x4

	auditArchX8664   = 0xc000003e // AUDIT_ARCH_X86_64
	auditArchAArch64 = 0xc00000b7 // AUDIT_ARCH_AARCH64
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
	allowed     []uint32
}

func seccompSpecAMD64() seccompArchSpec {
	return seccompArchSpec{
		name:        "linux/amd64",
		auditArch:   auditArchX8664,
		sysMmap:     amd64SysMmap,
		sysMprotect: amd64SysMprotect,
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
			// Go runtime threads, timers, scheduling, and signals.
			amd64SysFutex,
			amd64SysClone,
			amd64SysSetRobustList,
			amd64SysSchedYield,
			amd64SysSchedGetaffinity,
			amd64SysNanosleep,
			amd64SysClockNanosleep,
			amd64SysClockGettime,
			amd64SysGettimeofday,
			amd64SysGetpid,
			amd64SysGettid,
			amd64SysTgkill,
			amd64SysTkill,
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
			// Go runtime threads, timers, scheduling, and signals.
			arm64SysFutex,
			arm64SysClone,
			arm64SysSetRobustList,
			arm64SysSchedYield,
			arm64SysSchedGetaffinity,
			arm64SysNanosleep,
			arm64SysClockNanosleep,
			arm64SysClockGettime,
			arm64SysGettimeofday,
			arm64SysGetpid,
			arm64SysGettid,
			arm64SysTgkill,
			arm64SysTkill,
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

func buildSeccompProgramForSpec(spec seccompArchSpec) []sockFilter {
	allowed := spec.allowed
	if len(allowed) > 250 {
		panic("seccomp allowlist exceeds BPF jump range")
	}
	prog := make([]sockFilter, 0, 14+len(allowed))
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
	// 4. Strict allowlist of steady-state Go runtime and pipe I/O syscalls.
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
