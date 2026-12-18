//go:build linux && (amd64 || arm64)

package main

import (
	"fmt"
	"runtime"
	"syscall"
	"unsafe"
)

const (
	prSetPdeathsig         = 1
	prSetDumpable          = 4
	prSetNoNewPrivs        = 38
	seccompSetModeFilter   = 1
	seccompFilterFlagTsync = 1
)

// Compile-time check that seccompErrnoEperm matches Linux syscall.EPERM.
const _ = uint(int(syscall.EPERM)-seccompErrnoEperm) + uint(seccompErrnoEperm-int(syscall.EPERM))

type sockFprog struct {
	len    uint16
	_      [6]byte
	filter *sockFilter
}

func buildSeccompProgram() []sockFilter {
	return buildSeccompProgramForSpec(currentSeccompSpec(), uint32(syscall.Getpid()))
}

func buildOuterSeccompProgram() []sockFilter {
	return buildOuterSeccompProgramForSpec(currentSeccompSpec(), uint32(syscall.Getpid()))
}

func installSeccompTSYNC(prog []sockFilter) error {
	// PR_SET_NO_NEW_PRIVS is per-thread; pin the OS thread across prctl and
	// seccomp(TSYNC) so the Go scheduler cannot migrate between the two calls.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if _, _, errno := syscall.Syscall(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_NO_NEW_PRIVS): %w", errno)
	}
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
	return installSeccompTSYNC(buildSeccompProgram())
}
