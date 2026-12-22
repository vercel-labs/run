//go:build linux

package main

import (
	"fmt"
	"runtime/debug"
	"syscall"
)

const wasmRuntimeHeadroomBytes = 128 << 20

// applyWasmProcessMemoryLimit enforces both Go's GC memory ceiling and the
// Linux kernel RLIMIT_DATA ceiling (which since Linux 4.7 bounds all private
// writable anonymous mmap allocations and brk heap growth without interfering
// with Go's PROT_NONE virtual address-space arena reservations).
func applyWasmProcessMemoryLimit(memoryLimitBytes int, sandboxed bool) error {
	debug.SetGCPercent(100)
	debug.SetMemoryLimit(int64(memoryLimitBytes) + (32 << 20))
	if !sandboxed {
		return nil
	}
	var cur syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_DATA, &cur); err != nil {
		return fmt.Errorf("getrlimit DATA: %w", err)
	}
	want := uint64(memoryLimitBytes) + wasmRuntimeHeadroomBytes
	if cur.Max != ^uint64(0) && want > cur.Max {
		want = cur.Max
	}
	if err := syscall.Setrlimit(syscall.RLIMIT_DATA, &syscall.Rlimit{Cur: want, Max: want}); err != nil {
		return fmt.Errorf("setrlimit DATA: %w", err)
	}
	return nil
}
