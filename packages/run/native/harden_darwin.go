//go:build darwin

package main

import (
	"fmt"
	"syscall"
)

const ptDenyAttach = 31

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
	if _, _, errno := syscall.Syscall6(syscall.SYS_PTRACE, ptDenyAttach, 0, 0, 0, 0, 0); errno != 0 {
		return fmt.Errorf("ptrace(PT_DENY_ATTACH): %w", errno)
	}
	return nil
}
