//go:build windows

package main

import (
	"flag"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"unsafe"
)

var (
	procVirtualAlloc       = kernel32DLL.NewProc("VirtualAlloc")
	procVirtualFree        = kernel32DLL.NewProc("VirtualFree")
	windowsJailWriteTarget = flag.String("run-jail-write-target", "", "internal test flag for jailed child write check")
)

const (
	memCommit     = 0x1000
	memReserve    = 0x2000
	memRelease    = 0x8000
	pageReadWrite = 0x04
	pageExecuteRW = 0x40
)

func TestWindowsHardenProcessACG(t *testing.T) {
	if os.Getenv("RUN_WINDOWS_ACG_HELPER") == "1" {
		if err := hardenProcess(); err != nil {
			t.Fatalf("hardenProcess failed: %v", err)
		}
		// RW allocation must still succeed.
		rw, _, err := procVirtualAlloc.Call(0, 4096, memCommit|memReserve, pageReadWrite)
		if rw == 0 {
			t.Fatalf("expected RW VirtualAlloc to succeed under ACG, got %v", err)
		}
		_, _, _ = procVirtualFree.Call(rw, 0, memRelease)

		// RWX allocation must be blocked by ACG (ProhibitDynamicCode).
		rwx, _, _ := procVirtualAlloc.Call(0, 4096, memCommit|memReserve, pageExecuteRW)
		if rwx != 0 {
			_, _, _ = procVirtualFree.Call(rwx, 0, memRelease)
			t.Fatal("expected RWX VirtualAlloc to be blocked after hardenProcess")
		}
		return
	}

	cmd := exec.Command(os.Args[0], "-test.run=^TestWindowsHardenProcessACG$")
	cmd.Env = append(os.Environ(), "RUN_WINDOWS_ACG_HELPER=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("windows ACG helper failed: %v\n%s", err, out)
	}
}

func TestWindowsJailContainmentChild(t *testing.T) {
	if *windowsJailWriteTarget == "" {
		t.Skip("invoked only as jailed child by TestWindowsJailContainment")
	}
	// 1. Environment must be empty (no leaked host secrets).
	if env := os.Environ(); len(env) != 0 {
		t.Fatalf("expected empty environment inside Windows jail, got %v", env)
	}
	if err := hardenProcess(); err != nil {
		t.Fatalf("hardenProcess inside windows jail failed: %v", err)
	}
	// 2. Job Object ACTIVE_PROCESS=1 must prevent spawning child processes.
	if err := exec.Command("cmd.exe", "/c", "echo", "escaped").Run(); err == nil {
		t.Fatal("expected child process spawn to fail inside Windows Job Object")
	}
	// 3. Low IL (S-1-16-4096) must prevent writing to a Medium-IL temp dir.
	if err := os.WriteFile(*windowsJailWriteTarget, []byte("escaped"), 0o600); err == nil {
		t.Fatalf("expected write to %q to fail under Low IL", *windowsJailWriteTarget)
	}
	// 4. ACG must block RWX allocation while allowing RW allocation.
	rw, _, err := procVirtualAlloc.Call(0, 4096, memCommit|memReserve, pageReadWrite)
	if rw == 0 {
		t.Fatalf("expected RW VirtualAlloc to succeed under ACG, got %v", err)
	}
	_, _, _ = procVirtualFree.Call(rw, 0, memRelease)
	rwx, _, _ := procVirtualAlloc.Call(0, 4096, memCommit|memReserve, pageExecuteRW)
	if rwx != 0 {
		_, _, _ = procVirtualFree.Call(rwx, 0, memRelease)
		t.Fatal("expected RWX VirtualAlloc to be blocked inside Windows jail")
	}
	// 5. Verify Win32k + ExtensionPoint + DynamicCode mitigations are active.
	for _, tc := range []struct {
		name   string
		policy uint32
		flag   uint32
	}{
		{"DynamicCode", processDynamicCodePolicy, prohibitDynamicCodeFlag},
		{"Win32kDisable", processSystemCallDisablePolicy, disallowWin32kSystemCallsFlag},
		{"ExtensionPoint", processExtensionPointDisablePol, disableExtensionPointFlag},
	} {
		flags, err := getMitigationFlags(tc.policy)
		if err != nil {
			t.Fatalf("getMitigationFlags(%s): %v", tc.name, err)
		}
		if (flags & tc.flag) == 0 {
			t.Fatalf("expected mitigation %s to be enabled, got 0x%x", tc.name, flags)
		}
	}
}

func TestWindowsJailContainment(t *testing.T) {
	// Verify 64-bit JOBOBJECT_EXTENDED_LIMIT_INFORMATION layout size (144 bytes).
	if got := unsafe.Sizeof(jobObjectExtendedLimitInfo{}); got != 144 {
		t.Fatalf("expected jobObjectExtendedLimitInfo size 144, got %d", got)
	}
	if _, _, err := validateJailChildArgs([]string{"--jail"}); err == nil {
		t.Fatal("expected recursive --jail flag to be rejected")
	}

	writeTarget := filepath.Join(t.TempDir(), "should-fail.txt")
	code, err := spawnJailedWindowsChild(
		os.Args[0],
		[]string{
			"-test.run=^TestWindowsJailContainmentChild$",
			"-run-jail-write-target=" + writeTarget,
		},
		false,
		false,
		false,
	)
	if err != nil {
		t.Fatalf("spawnJailedWindowsChild failed: %v", err)
	}
	if code != 0 {
		probes := []struct {
			name string
			mod  func(*windowsJailOptions)
		}{
			{"no-token", func(o *windowsJailOptions) { o.useRestrictedToken = false }},
			{"no-lowil", func(o *windowsJailOptions) { o.integritySID = "" }},
			{"no-lua", func(o *windowsJailOptions) { o.useLuaToken = false }},
			{"no-lua-no-lowil", func(o *windowsJailOptions) { o.useLuaToken = false; o.integritySID = "" }},
			{"no-win32k-create", func(o *windowsJailOptions) { o.useWin32kAtCreate = false }},
			{"no-uilimit", func(o *windowsJailOptions) { o.useUILimit = false }},
			{"with-systemroot", func(o *windowsJailOptions) { o.includeSystemRoot = true }},
		}
		for _, p := range probes {
			o := defaultWindowsJailOptions(false, false, false)
			p.mod(&o)
			pc, pe := spawnJailedWindowsChildWithOptions(os.Args[0], []string{"-test.run=^TestWindowsJailContainmentChild$"}, o)
			t.Logf("probe %-18s => code=%d (0x%08x) err=%v", p.name, pc, uint32(pc), pe)
		}
		t.Fatalf("jailed Windows child failed with exit code %d (0x%08x)", code, uint32(code))
	}
}
