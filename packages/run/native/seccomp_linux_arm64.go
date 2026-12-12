//go:build linux && arm64

package main

import "syscall"

const sysSeccomp = syscall.SYS_SECCOMP

func currentSeccompSpec() seccompArchSpec {
	return seccompSpecARM64()
}

// Compile-time verification that platform-independent arm64 syscall numbers in
// seccomp_bpf.go match Go's linux/arm64 syscall package constants.
const (
	_ = uint(syscall.SYS_READ-arm64SysRead) + uint(arm64SysRead-syscall.SYS_READ)
	_ = uint(syscall.SYS_WRITE-arm64SysWrite) + uint(arm64SysWrite-syscall.SYS_WRITE)
	_ = uint(syscall.SYS_CLOSE-arm64SysClose) + uint(arm64SysClose-syscall.SYS_CLOSE)
	_ = uint(syscall.SYS_FSTAT-arm64SysFstat) + uint(arm64SysFstat-syscall.SYS_FSTAT)
	_ = uint(syscall.SYS_FCNTL-arm64SysFcntl) + uint(arm64SysFcntl-syscall.SYS_FCNTL)
	_ = uint(syscall.SYS_PIPE2-arm64SysPipe2) + uint(arm64SysPipe2-syscall.SYS_PIPE2)
	_ = uint(syscall.SYS_EVENTFD2-arm64SysEventfd2) + uint(arm64SysEventfd2-syscall.SYS_EVENTFD2)
	_ = uint(syscall.SYS_EPOLL_CREATE1-arm64SysEpollCreate1) + uint(arm64SysEpollCreate1-syscall.SYS_EPOLL_CREATE1)
	_ = uint(syscall.SYS_EPOLL_CTL-arm64SysEpollCtl) + uint(arm64SysEpollCtl-syscall.SYS_EPOLL_CTL)
	_ = uint(syscall.SYS_EPOLL_PWAIT-arm64SysEpollPwait) + uint(arm64SysEpollPwait-syscall.SYS_EPOLL_PWAIT)
	_ = uint(syscall.SYS_PPOLL-arm64SysPpoll) + uint(arm64SysPpoll-syscall.SYS_PPOLL)
	_ = uint(syscall.SYS_MMAP-arm64SysMmap) + uint(arm64SysMmap-syscall.SYS_MMAP)
	_ = uint(syscall.SYS_MPROTECT-arm64SysMprotect) + uint(arm64SysMprotect-syscall.SYS_MPROTECT)
	_ = uint(syscall.SYS_MUNMAP-arm64SysMunmap) + uint(arm64SysMunmap-syscall.SYS_MUNMAP)
	_ = uint(syscall.SYS_MADVISE-arm64SysMadvise) + uint(arm64SysMadvise-syscall.SYS_MADVISE)
	_ = uint(syscall.SYS_MINCORE-arm64SysMincore) + uint(arm64SysMincore-syscall.SYS_MINCORE)
	_ = uint(syscall.SYS_BRK-arm64SysBrk) + uint(arm64SysBrk-syscall.SYS_BRK)
	_ = uint(syscall.SYS_FUTEX-arm64SysFutex) + uint(arm64SysFutex-syscall.SYS_FUTEX)
	_ = uint(syscall.SYS_CLONE-arm64SysClone) + uint(arm64SysClone-syscall.SYS_CLONE)
	_ = uint(syscall.SYS_SET_ROBUST_LIST-arm64SysSetRobustList) + uint(arm64SysSetRobustList-syscall.SYS_SET_ROBUST_LIST)
	_ = uint(syscall.SYS_SCHED_YIELD-arm64SysSchedYield) + uint(arm64SysSchedYield-syscall.SYS_SCHED_YIELD)
	_ = uint(syscall.SYS_SCHED_GETAFFINITY-arm64SysSchedGetaffinity) + uint(arm64SysSchedGetaffinity-syscall.SYS_SCHED_GETAFFINITY)
	_ = uint(syscall.SYS_NANOSLEEP-arm64SysNanosleep) + uint(arm64SysNanosleep-syscall.SYS_NANOSLEEP)
	_ = uint(syscall.SYS_CLOCK_NANOSLEEP-arm64SysClockNanosleep) + uint(arm64SysClockNanosleep-syscall.SYS_CLOCK_NANOSLEEP)
	_ = uint(syscall.SYS_CLOCK_GETTIME-arm64SysClockGettime) + uint(arm64SysClockGettime-syscall.SYS_CLOCK_GETTIME)
	_ = uint(syscall.SYS_GETTIMEOFDAY-arm64SysGettimeofday) + uint(arm64SysGettimeofday-syscall.SYS_GETTIMEOFDAY)
	_ = uint(syscall.SYS_GETPID-arm64SysGetpid) + uint(arm64SysGetpid-syscall.SYS_GETPID)
	_ = uint(syscall.SYS_GETTID-arm64SysGettid) + uint(arm64SysGettid-syscall.SYS_GETTID)
	_ = uint(syscall.SYS_TGKILL-arm64SysTgkill) + uint(arm64SysTgkill-syscall.SYS_TGKILL)
	_ = uint(syscall.SYS_TKILL-arm64SysTkill) + uint(arm64SysTkill-syscall.SYS_TKILL)
	_ = uint(syscall.SYS_RT_SIGACTION-arm64SysRtSigaction) + uint(arm64SysRtSigaction-syscall.SYS_RT_SIGACTION)
	_ = uint(syscall.SYS_RT_SIGPROCMASK-arm64SysRtSigprocmask) + uint(arm64SysRtSigprocmask-syscall.SYS_RT_SIGPROCMASK)
	_ = uint(syscall.SYS_RT_SIGRETURN-arm64SysRtSigreturn) + uint(arm64SysRtSigreturn-syscall.SYS_RT_SIGRETURN)
	_ = uint(syscall.SYS_SIGALTSTACK-arm64SysSigaltstack) + uint(arm64SysSigaltstack-syscall.SYS_SIGALTSTACK)
	_ = uint(syscall.SYS_RESTART_SYSCALL-arm64SysRestartSyscall) + uint(arm64SysRestartSyscall-syscall.SYS_RESTART_SYSCALL)
	_ = uint(syscall.SYS_GETRANDOM-arm64SysGetrandom) + uint(arm64SysGetrandom-syscall.SYS_GETRANDOM)
	_ = uint(syscall.SYS_EXIT-arm64SysExit) + uint(arm64SysExit-syscall.SYS_EXIT)
	_ = uint(syscall.SYS_EXIT_GROUP-arm64SysExitGroup) + uint(arm64SysExitGroup-syscall.SYS_EXIT_GROUP)
)
