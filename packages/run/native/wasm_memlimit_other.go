//go:build !linux

package main

import "runtime/debug"

// applyWasmProcessMemoryLimit bounds Go heap growth for untrusted WebAssembly
// execution. On Windows, the parent --jail launcher additionally enforces a
// kernel Job Object memory ceiling on the AppContainer worker process.
func applyWasmProcessMemoryLimit(memoryLimitBytes int, _ bool) error {
	debug.SetGCPercent(100)
	debug.SetMemoryLimit(int64(memoryLimitBytes) + (32 << 20))
	return nil
}
