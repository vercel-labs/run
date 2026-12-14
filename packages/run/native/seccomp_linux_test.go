//go:build linux && (amd64 || arm64)

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"testing"
)

func TestSeccompSubprocessHelper(t *testing.T) {
	if os.Getenv("RUN_TEST_SECCOMP_HELPER") != "1" {
		return
	}
	if err := hardenProcess(); err != nil {
		t.Fatalf("hardenProcess failed: %v", err)
	}
	// Filesystem open must be denied with EPERM.
	if _, err := os.Open("/etc/hosts"); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on open, got %v", err)
	}
	// Socket creation must be denied with EPERM.
	if _, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on socket, got %v", err)
	}
	// PROT_EXEC mmap must be denied with EPERM (W^X).
	if _, err := syscall.Mmap(-1, 0, 4096, syscall.PROT_READ|syscall.PROT_EXEC, syscall.MAP_PRIVATE|syscall.MAP_ANONYMOUS); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on PROT_EXEC mmap, got %v", err)
	}
	// Anonymous RW mmap must still succeed.
	mem, err := syscall.Mmap(-1, 0, 4096, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_PRIVATE|syscall.MAP_ANONYMOUS)
	if err != nil {
		t.Fatalf("expected RW mmap to succeed, got %v", err)
	}
	// Upgrading RW memory to PROT_EXEC via mprotect must be denied with EPERM.
	if err := syscall.Mprotect(mem, syscall.PROT_READ|syscall.PROT_EXEC); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on PROT_EXEC mprotect, got %v", err)
	}
	_ = syscall.Munmap(mem)
}

func TestSeccompEnforcesAllowlistAndWX(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-test.run=^TestSeccompSubprocessHelper$")
	cmd.Env = append(os.Environ(), "RUN_TEST_SECCOMP_HELPER=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("seccomp helper failed: %v\n%s", err, out)
	}
}
