//go:build linux && (amd64 || arm64)

package main

import (
	"encoding/binary"
	"fmt"
	"os"
	"strconv"
	"syscall"
	"unsafe"
)

const (
	// Landlock LSM syscall numbers are identical on linux/amd64 and linux/arm64.
	sysLandlockCreateRuleset = 444
	sysLandlockAddRule       = 445
	sysLandlockRestrictSelf  = 446

	landlockCreateRulesetVersion = 1 << 0
	landlockRulePathBeneath      = 1

	// Landlock ABI v1 filesystem access rights (bits 0..12).
	landlockAccessFSExecute    = uint64(1) << 0
	landlockAccessFSWriteFile  = uint64(1) << 1
	landlockAccessFSReadFile   = uint64(1) << 2
	landlockAccessFSReadDir    = uint64(1) << 3
	landlockAccessFSRemoveDir  = uint64(1) << 4
	landlockAccessFSRemoveFile = uint64(1) << 5
	landlockAccessFSMakeChar   = uint64(1) << 6
	landlockAccessFSMakeDir    = uint64(1) << 7
	landlockAccessFSMakeReg    = uint64(1) << 8
	landlockAccessFSMakeSock   = uint64(1) << 9
	landlockAccessFSMakeFifo   = uint64(1) << 10
	landlockAccessFSMakeBlock  = uint64(1) << 11
	landlockAccessFSMakeSym    = uint64(1) << 12
	landlockAccessFSTruncate   = uint64(1) << 14 // ABI v3

	landlockHandledV1 = (uint64(1) << 13) - 1

	precompileMaxFileSize = 64 << 20
)

// allThreadsSyscallOrCurrent runs trap across all Go OS threads via
// syscall.AllThreadsSyscall (used in CGO_ENABLED=0 production builds) and falls
// back to syscall.Syscall only when ENOTSUP is returned under CGO_ENABLED=1
// (such as `go test -race`).
func allThreadsSyscallOrCurrent(trap, a1, a2, a3 uintptr) syscall.Errno {
	_, _, errno := syscall.AllThreadsSyscall(trap, a1, a2, a3)
	if errno == syscall.ENOTSUP {
		_, _, errno = syscall.Syscall(trap, a1, a2, a3)
	}
	return errno
}

// A container policy can deny individual Landlock syscalls even when the
// kernel supports them. Only tolerate availability errors for Landlock itself.
func landlockSetupError(operation string, errno syscall.Errno) error {
	switch errno {
	case 0, syscall.ENOSYS, syscall.EOPNOTSUPP, syscall.EPERM, syscall.EACCES:
		return nil
	default:
		return fmt.Errorf("%s: %w", operation, errno)
	}
}

func restrictLinuxLandlock(rulesetFd uintptr) error {
	errno := allThreadsSyscallOrCurrent(sysLandlockRestrictSelf, rulesetFd, 0, 0)
	return landlockSetupError("landlock_restrict_self", errno)
}

// Landlock provides optional filesystem restrictions. The caller always
// installs the mandatory outer seccomp filter before loading the runtime.
func applyLinuxLandlock(mode, absCacheDir string) error {
	abi, _, errno := syscall.Syscall(
		sysLandlockCreateRuleset,
		0,
		0,
		landlockCreateRulesetVersion,
	)
	if errno != 0 {
		return landlockSetupError("landlock version query", errno)
	}
	if abi < 1 {
		return nil
	}

	handled := landlockHandledV1
	if abi >= 3 {
		handled |= landlockAccessFSTruncate
	}

	var rulesetAttr [8]byte
	binary.LittleEndian.PutUint64(rulesetAttr[0:8], handled)
	rulesetFd, _, errno := syscall.Syscall(
		sysLandlockCreateRuleset,
		uintptr(unsafe.Pointer(&rulesetAttr[0])),
		uintptr(len(rulesetAttr)),
		0,
	)
	if errno != 0 {
		return landlockSetupError("landlock_create_ruleset", errno)
	}
	defer syscall.Close(int(rulesetFd))

	if absCacheDir != "" && (mode == "run" || mode == "precompile") {
		var allowed uint64
		if mode == "precompile" {
			allowed = landlockAccessFSReadFile |
				landlockAccessFSReadDir |
				landlockAccessFSWriteFile |
				landlockAccessFSMakeDir |
				landlockAccessFSMakeReg |
				landlockAccessFSRemoveFile |
				landlockAccessFSRemoveDir
			if abi >= 3 {
				allowed |= landlockAccessFSTruncate
			}
		} else {
			allowed = landlockAccessFSReadFile | landlockAccessFSReadDir
		}

		dirFd, err := syscall.Open(absCacheDir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
		if err != nil {
			// A cached invocation can compile in memory if the cache vanished.
			// Keep the empty ruleset in that case. Precompile needs its staging dir.
			if mode == "run" && (os.IsNotExist(err) || os.IsPermission(err) || err == syscall.ESTALE) {
				return restrictLinuxLandlock(rulesetFd)
			}
			return fmt.Errorf("landlock open cache dir: %w", err)
		}
		// struct landlock_path_beneath_attr is __attribute__((packed)):
		// 8-byte little-endian allowed_access + 4-byte little-endian parent_fd (12 bytes total).
		var pathBeneath [12]byte
		binary.LittleEndian.PutUint64(pathBeneath[0:8], allowed)
		binary.LittleEndian.PutUint32(pathBeneath[8:12], uint32(dirFd))
		_, _, addErr := syscall.Syscall6(
			sysLandlockAddRule,
			rulesetFd,
			landlockRulePathBeneath,
			uintptr(unsafe.Pointer(&pathBeneath[0])),
			0,
			0,
			0,
		)
		_ = syscall.Close(dirFd)
		if addErr != 0 {
			return landlockSetupError("landlock_add_rule", addErr)
		}
	}

	return restrictLinuxLandlock(rulesetFd)
}

// Only stdio is part of the launcher contract. Descriptors inherited through
// exec cannot have FD_CLOEXEC set. Keep close-on-exec descriptors opened since
// exec, including the Go runtime's epoll and eventfd handles.
func closeInheritedFDs() error {
	dir, err := os.Open("/proc/self/fd")
	if err != nil {
		return err
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return err
	}
	for _, name := range names {
		fd, err := strconv.Atoi(name)
		if err != nil {
			return err
		}
		if fd <= 2 {
			continue
		}
		flags, _, errno := syscall.Syscall(syscall.SYS_FCNTL, uintptr(fd), syscall.F_GETFD, 0)
		if errno == syscall.EBADF {
			continue // A transient runtime descriptor has already closed.
		}
		if errno != 0 {
			return fmt.Errorf("inspect fd %d: %w", fd, errno)
		}
		if flags&syscall.FD_CLOEXEC == 0 {
			if err := syscall.Close(fd); err != nil {
				return fmt.Errorf("close fd %d: %w", fd, err)
			}
		}
	}
	return nil
}

// prepareLinuxSelfJail applies unprivileged Linux process containment for
// environments without Bubblewrap or user namespaces (such as AWS Lambda and
// restricted containers). It runs at process startup before precompiling or
// loading the AOT cache; hardenProcess() then stacks the stricter inner
// syscall allowlist + W^X filter before any untrusted guest JS executes.
func prepareLinuxSelfJail(mode, absCacheDir string, expectedParentPID int) error {
	if errno := allThreadsSyscallOrCurrent(syscall.SYS_PRCTL, prSetPdeathsig, uintptr(syscall.SIGKILL), 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_PDEATHSIG): %w", errno)
	}
	// The launcher supplied its PID before spawn. Even the first getppid in
	// this process could already see a reaper if the launcher exited early.
	if os.Getppid() != expectedParentPID {
		return fmt.Errorf("parent process exited before self-jail armed")
	}
	if err := closeInheritedFDs(); err != nil {
		return fmt.Errorf("close inherited descriptors: %w", err)
	}
	if errno := allThreadsSyscallOrCurrent(syscall.SYS_PRCTL, prSetDumpable, 0, 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_DUMPABLE): %w", errno)
	}
	// Detach from any controlling terminal/session (best-effort if already leader).
	_, _ = syscall.Setsid()
	if err := syscall.Chdir("/"); err != nil {
		return fmt.Errorf("chdir(/): %w", err)
	}
	syscall.Umask(0o077)

	if err := syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{Cur: 0, Max: 0}); err != nil {
		return fmt.Errorf("setrlimit CORE: %w", err)
	}
	maxFileSize := uint64(0)
	if mode == "precompile" {
		maxFileSize = precompileMaxFileSize
	}
	if err := syscall.Setrlimit(syscall.RLIMIT_FSIZE, &syscall.Rlimit{Cur: maxFileSize, Max: maxFileSize}); err != nil {
		return fmt.Errorf("setrlimit FSIZE: %w", err)
	}

	if errno := allThreadsSyscallOrCurrent(syscall.SYS_PRCTL, prSetNoNewPrivs, 1, 0); errno != 0 {
		return fmt.Errorf("prctl(PR_SET_NO_NEW_PRIVS): %w", errno)
	}
	if err := applyLinuxLandlock(mode, absCacheDir); err != nil {
		return err
	}
	return installSeccompTSYNC(buildOuterSeccompProgram())
}
