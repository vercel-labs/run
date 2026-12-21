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

func TestLandlockSetupErrors(t *testing.T) {
	for _, errno := range []syscall.Errno{0, syscall.ENOSYS, syscall.EOPNOTSUPP, syscall.EPERM, syscall.EACCES} {
		if err := landlockSetupError("landlock", errno); err != nil {
			t.Errorf("unexpected error for %v: %v", errno, err)
		}
	}
	for _, errno := range []syscall.Errno{syscall.EINVAL, syscall.EBADF, syscall.ENOMEM} {
		if err := landlockSetupError("landlock", errno); !errors.Is(err, errno) {
			t.Errorf("expected %v, got %v", errno, err)
		}
	}
}

func TestLinuxSelfJailSubprocessHelper(t *testing.T) {
	mode := os.Getenv("RUN_TEST_LINUX_JAIL_MODE")
	if mode == "" {
		return
	}
	cacheDir := os.Getenv("RUN_TEST_LINUX_JAIL_CACHE")
	if mode == "wrong-parent" {
		err := prepareLinuxSelfJail("precompile", cacheDir, os.Getpid())
		if err == nil || err.Error() != "parent process exited before self-jail armed" {
			t.Fatalf("expected parent mismatch before precompilation, got %v", err)
		}
		return
	}
	if err := prepareLinuxSelfJail(mode, cacheDir, os.Getppid()); err != nil {
		t.Fatalf("prepareLinuxSelfJail(%q) failed: %v", mode, err)
	}
	wd, err := os.Getwd()
	if err != nil || wd != "/" {
		t.Fatalf("expected cwd /, got %q (%v)", wd, err)
	}
	// Outer seccomp must deny socket creation, kill, tkill, cross-PID tgkill,
	// and process-forking clone immediately, while still allowing self tgkill.
	if _, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM, 0); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on socket under outer seccomp, got %v", err)
	}
	if err := syscall.Kill(os.Getpid(), 0); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on kill under outer seccomp, got %v", err)
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_TKILL, uintptr(syscall.Gettid()), 0, 0); errno != syscall.EPERM {
		t.Fatalf("expected EPERM on tkill under outer seccomp, got %v", errno)
	}
	if err := syscall.Tgkill(os.Getppid(), os.Getppid(), 0); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on cross-PID tgkill(ppid) under outer seccomp, got %v", err)
	}
	if err := syscall.Tgkill(os.Getpid(), syscall.Gettid(), 0); err != nil {
		t.Fatalf("expected self tgkill to succeed under outer seccomp, got %v", err)
	}
	if _, _, errno := syscall.Syscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0); errno != syscall.EPERM {
		t.Fatalf("expected EPERM on process-forking clone under outer seccomp, got %v", errno)
	}
	if mode == "run" && cacheDir != "" && os.Getenv("RUN_TEST_CACHE_REMOVED") == "" {
		// Reading an existing file inside cacheDir must succeed before inner seccomp.
		if data, err := os.ReadFile(cacheDir + "/marker"); err != nil || string(data) != "ok" {
			t.Fatalf("expected read of cacheDir/marker to succeed, got %q (%v)", string(data), err)
		}
		// Writing into cacheDir must fail (RLIMIT_FSIZE=0 and/or Landlock read-only).
		if err := os.WriteFile(cacheDir+"/evil", []byte("x"), 0o600); err == nil {
			t.Fatal("expected write into read-only cacheDir to fail")
		}
	}
	// Stacking the inner seccomp allowlist + W^X filter on top must succeed.
	if err := hardenProcess(); err != nil {
		t.Fatalf("stacked hardenProcess failed: %v", err)
	}
	if _, err := os.Open("/etc/hosts"); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on open after stacked hardenProcess, got %v", err)
	}
	if _, err := syscall.Mmap(-1, 0, 4096, syscall.PROT_READ|syscall.PROT_EXEC, syscall.MAP_PRIVATE|syscall.MAP_ANONYMOUS); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("expected EPERM on PROT_EXEC mmap after stacked hardenProcess, got %v", err)
	}
}

func TestLinuxSelfJailEnforcement(t *testing.T) {
	t.Run("wrong-parent", func(t *testing.T) {
		cmd := exec.Command(os.Args[0], "-test.run=^TestLinuxSelfJailSubprocessHelper$")
		cmd.Env = append(os.Environ(), "RUN_TEST_LINUX_JAIL_MODE=wrong-parent")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("linux self-jail parent check failed: %v\n%s", err, out)
		}
	})

	t.Run("interpret", func(t *testing.T) {
		cmd := exec.Command(os.Args[0], "-test.run=^TestLinuxSelfJailSubprocessHelper$")
		cmd.Env = append(os.Environ(), "RUN_TEST_LINUX_JAIL_MODE=interpret")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("linux self-jail interpret helper failed: %v\n%s", err, out)
		}
	})

	t.Run("removed-cache", func(t *testing.T) {
		cmd := exec.Command(os.Args[0], "-test.run=^TestLinuxSelfJailSubprocessHelper$")
		cmd.Env = append(os.Environ(),
			"RUN_TEST_LINUX_JAIL_MODE=run",
			"RUN_TEST_LINUX_JAIL_CACHE="+t.TempDir()+"/missing",
			"RUN_TEST_CACHE_REMOVED=1",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("linux self-jail missing cache helper failed: %v\n%s", err, out)
		}
	})

	t.Run("readonly-cache", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(dir+"/marker", []byte("ok"), 0o600); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(os.Args[0], "-test.run=^TestLinuxSelfJailSubprocessHelper$")
		cmd.Env = append(os.Environ(),
			"RUN_TEST_LINUX_JAIL_MODE=run",
			"RUN_TEST_LINUX_JAIL_CACHE="+dir,
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("linux self-jail cache helper failed: %v\n%s", err, out)
		}
	})
}
