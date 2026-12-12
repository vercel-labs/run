//go:build linux && amd64

package main

import "syscall"

const (
	auditArch    = 0xc000003e // AUDIT_ARCH_X86_64
	sysSeccomp   = 317
	sysGetrandom = 318
)

func allowedSyscalls() []uint32 {
	return []uint32{
		// Pipe I/O (no open/openat/creat/socket/execve).
		syscall.SYS_READ,
		syscall.SYS_WRITE,
		syscall.SYS_CLOSE,
		syscall.SYS_FSTAT,
		syscall.SYS_FCNTL,
		syscall.SYS_PIPE2,
		syscall.SYS_EVENTFD2,
		syscall.SYS_EPOLL_CREATE1,
		syscall.SYS_EPOLL_CTL,
		syscall.SYS_EPOLL_WAIT,
		syscall.SYS_EPOLL_PWAIT,
		syscall.SYS_PPOLL,
		// Non-executable memory management (mmap/mprotect checked separately).
		syscall.SYS_MUNMAP,
		syscall.SYS_MADVISE,
		syscall.SYS_MINCORE,
		syscall.SYS_BRK,
		// Go runtime threads, timers, scheduling, and signals.
		syscall.SYS_FUTEX,
		syscall.SYS_CLONE,
		syscall.SYS_SET_ROBUST_LIST,
		syscall.SYS_SCHED_YIELD,
		syscall.SYS_SCHED_GETAFFINITY,
		syscall.SYS_NANOSLEEP,
		syscall.SYS_CLOCK_NANOSLEEP,
		syscall.SYS_CLOCK_GETTIME,
		syscall.SYS_GETTIMEOFDAY,
		syscall.SYS_GETPID,
		syscall.SYS_GETTID,
		syscall.SYS_TGKILL,
		syscall.SYS_TKILL,
		syscall.SYS_RT_SIGACTION,
		syscall.SYS_RT_SIGPROCMASK,
		syscall.SYS_RT_SIGRETURN,
		syscall.SYS_SIGALTSTACK,
		syscall.SYS_RESTART_SYSCALL,
		syscall.SYS_ARCH_PRCTL,
		sysGetrandom,
		syscall.SYS_EXIT,
		syscall.SYS_EXIT_GROUP,
	}
}
