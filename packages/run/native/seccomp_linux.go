//go:build linux && (amd64 || arm64)

package main

import (
	"fmt"
	"runtime"
	"syscall"
	"unsafe"
)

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
	seccompRetEperm       = seccompRetErrno | uint32(syscall.EPERM)

	prSetNoNewPrivs        = 38
	seccompSetModeFilter   = 1
	seccompFilterFlagTsync = 1

	protExec = 0x4
)

type sockFilter struct {
	code uint16
	jt   uint8
	jf   uint8
	k    uint32
}

type sockFprog struct {
	len    uint16
	_      [6]byte
	filter *sockFilter
}

func buildSeccompProgram() []sockFilter {
	allowed := allowedSyscalls()
	if len(allowed) > 250 {
		panic("seccomp allowlist exceeds BPF jump range")
	}
	prog := make([]sockFilter, 0, 14+len(allowed))
	// 1. Validate architecture.
	prog = append(prog,
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 4},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 1, jf: 0, k: auditArch},
		sockFilter{code: bpfRET | bpfK, k: seccompRetKillProcess},
		// 2. Load syscall number.
		sockFilter{code: bpfLD | bpfW | bpfABS, k: 0},
		// 3. Enforce W^X on mmap/mprotect: block PROT_EXEC after AOT code is loaded.
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 1, jf: 0, k: uint32(syscall.SYS_MMAP)},
		sockFilter{code: bpfJMP | bpfJEQ | bpfK, jt: 0, jf: 6, k: uint32(syscall.SYS_MPROTECT)},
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

func hardenProcess() error {
	for _, resource := range []int{syscall.RLIMIT_CORE, syscall.RLIMIT_FSIZE} {
		if err := syscall.Setrlimit(resource, &syscall.Rlimit{Cur: 0, Max: 0}); err != nil {
			return fmt.Errorf("setrlimit %d: %w", resource, err)
		}
	}
	var nofile syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &nofile); err != nil {
		return fmt.Errorf("getrlimit NOFILE: %w", err)
	}
	const maxFds = 64
	if nofile.Cur > maxFds {
		nofile.Cur = maxFds
	}
	if nofile.Max > maxFds {
		nofile.Max = maxFds
	}
	if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &nofile); err != nil {
		return fmt.Errorf("setrlimit NOFILE: %w", err)
	}

	// PR_SET_NO_NEW_PRIVS is per-thread; pin the OS thread across prctl and
	// seccomp(TSYNC) so the Go scheduler cannot migrate between the two calls.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if _, _, errno := syscall.Syscall(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_NO_NEW_PRIVS): %w", errno)
	}
	prog := buildSeccompProgram()
	fprog := sockFprog{
		len:    uint16(len(prog)),
		filter: &prog[0],
	}
	r1, _, errno := syscall.Syscall(
		sysSeccomp,
		seccompSetModeFilter,
		seccompFilterFlagTsync,
		uintptr(unsafe.Pointer(&fprog)),
	)
	if errno != 0 {
		return fmt.Errorf("seccomp(TSYNC): %w", errno)
	}
	// With SECCOMP_FILTER_FLAG_TSYNC, a positive return value is the TID of a
	// thread that failed synchronization (with errno == 0 and no filter installed).
	if r1 != 0 {
		return fmt.Errorf("seccomp(TSYNC): failed to synchronize thread %d", r1)
	}
	return nil
}
