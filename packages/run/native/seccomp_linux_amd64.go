//go:build linux && amd64

package main

import "syscall"

const sysSeccomp = 317

func currentSeccompSpec() seccompArchSpec {
	return seccompSpecAMD64()
}

// Compile-time verification that platform-independent amd64 syscall numbers in
// seccomp_bpf.go match Go's linux/amd64 syscall package constants.
const (
	_ = uint(syscall.SYS_READ-amd64SysRead) + uint(amd64SysRead-syscall.SYS_READ)
	_ = uint(syscall.SYS_WRITE-amd64SysWrite) + uint(amd64SysWrite-syscall.SYS_WRITE)
	_ = uint(syscall.SYS_CLOSE-amd64SysClose) + uint(amd64SysClose-syscall.SYS_CLOSE)
	_ = uint(syscall.SYS_FSTAT-amd64SysFstat) + uint(amd64SysFstat-syscall.SYS_FSTAT)
	_ = uint(syscall.SYS_FCNTL-amd64SysFcntl) + uint(amd64SysFcntl-syscall.SYS_FCNTL)
	_ = uint(syscall.SYS_PIPE2-amd64SysPipe2) + uint(amd64SysPipe2-syscall.SYS_PIPE2)
	_ = uint(syscall.SYS_EVENTFD2-amd64SysEventfd2) + uint(amd64SysEventfd2-syscall.SYS_EVENTFD2)
	_ = uint(syscall.SYS_EPOLL_CREATE1-amd64SysEpollCreate1) + uint(amd64SysEpollCreate1-syscall.SYS_EPOLL_CREATE1)
	_ = uint(syscall.SYS_EPOLL_CTL-amd64SysEpollCtl) + uint(amd64SysEpollCtl-syscall.SYS_EPOLL_CTL)
	_ = uint(syscall.SYS_EPOLL_WAIT-amd64SysEpollWait) + uint(amd64SysEpollWait-syscall.SYS_EPOLL_WAIT)
	_ = uint(syscall.SYS_EPOLL_PWAIT-amd64SysEpollPwait) + uint(amd64SysEpollPwait-syscall.SYS_EPOLL_PWAIT)
	_ = uint(syscall.SYS_PPOLL-amd64SysPpoll) + uint(amd64SysPpoll-syscall.SYS_PPOLL)
	_ = uint(syscall.SYS_MMAP-amd64SysMmap) + uint(amd64SysMmap-syscall.SYS_MMAP)
	_ = uint(syscall.SYS_MPROTECT-amd64SysMprotect) + uint(amd64SysMprotect-syscall.SYS_MPROTECT)
	_ = uint(syscall.SYS_MUNMAP-amd64SysMunmap) + uint(amd64SysMunmap-syscall.SYS_MUNMAP)
	_ = uint(syscall.SYS_MADVISE-amd64SysMadvise) + uint(amd64SysMadvise-syscall.SYS_MADVISE)
	_ = uint(syscall.SYS_MINCORE-amd64SysMincore) + uint(amd64SysMincore-syscall.SYS_MINCORE)
	_ = uint(syscall.SYS_BRK-amd64SysBrk) + uint(amd64SysBrk-syscall.SYS_BRK)
	_ = uint(syscall.SYS_FUTEX-amd64SysFutex) + uint(amd64SysFutex-syscall.SYS_FUTEX)
	_ = uint(syscall.SYS_CLONE-amd64SysClone) + uint(amd64SysClone-syscall.SYS_CLONE)
	_ = uint(syscall.SYS_SET_ROBUST_LIST-amd64SysSetRobustList) + uint(amd64SysSetRobustList-syscall.SYS_SET_ROBUST_LIST)
	_ = uint(syscall.SYS_SCHED_YIELD-amd64SysSchedYield) + uint(amd64SysSchedYield-syscall.SYS_SCHED_YIELD)
	_ = uint(syscall.SYS_SCHED_GETAFFINITY-amd64SysSchedGetaffinity) + uint(amd64SysSchedGetaffinity-syscall.SYS_SCHED_GETAFFINITY)
	_ = uint(syscall.SYS_NANOSLEEP-amd64SysNanosleep) + uint(amd64SysNanosleep-syscall.SYS_NANOSLEEP)
	_ = uint(syscall.SYS_CLOCK_NANOSLEEP-amd64SysClockNanosleep) + uint(amd64SysClockNanosleep-syscall.SYS_CLOCK_NANOSLEEP)
	_ = uint(syscall.SYS_CLOCK_GETTIME-amd64SysClockGettime) + uint(amd64SysClockGettime-syscall.SYS_CLOCK_GETTIME)
	_ = uint(syscall.SYS_GETTIMEOFDAY-amd64SysGettimeofday) + uint(amd64SysGettimeofday-syscall.SYS_GETTIMEOFDAY)
	_ = uint(syscall.SYS_GETPID-amd64SysGetpid) + uint(amd64SysGetpid-syscall.SYS_GETPID)
	_ = uint(syscall.SYS_GETTID-amd64SysGettid) + uint(amd64SysGettid-syscall.SYS_GETTID)
	_ = uint(syscall.SYS_TGKILL-amd64SysTgkill) + uint(amd64SysTgkill-syscall.SYS_TGKILL)
	_ = uint(syscall.SYS_TKILL-amd64SysTkill) + uint(amd64SysTkill-syscall.SYS_TKILL)
	_ = uint(syscall.SYS_RT_SIGACTION-amd64SysRtSigaction) + uint(amd64SysRtSigaction-syscall.SYS_RT_SIGACTION)
	_ = uint(syscall.SYS_RT_SIGPROCMASK-amd64SysRtSigprocmask) + uint(amd64SysRtSigprocmask-syscall.SYS_RT_SIGPROCMASK)
	_ = uint(syscall.SYS_RT_SIGRETURN-amd64SysRtSigreturn) + uint(amd64SysRtSigreturn-syscall.SYS_RT_SIGRETURN)
	_ = uint(syscall.SYS_SIGALTSTACK-amd64SysSigaltstack) + uint(amd64SysSigaltstack-syscall.SYS_SIGALTSTACK)
	_ = uint(syscall.SYS_RESTART_SYSCALL-amd64SysRestartSyscall) + uint(amd64SysRestartSyscall-syscall.SYS_RESTART_SYSCALL)
	_ = uint(syscall.SYS_ARCH_PRCTL-amd64SysArchPrctl) + uint(amd64SysArchPrctl-syscall.SYS_ARCH_PRCTL)
	_ = uint(syscall.SYS_EXIT-amd64SysExit) + uint(amd64SysExit-syscall.SYS_EXIT)
	_ = uint(syscall.SYS_EXIT_GROUP-amd64SysExitGroup) + uint(amd64SysExitGroup-syscall.SYS_EXIT_GROUP)
)
