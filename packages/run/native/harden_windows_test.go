//go:build windows

package main

import (
	"flag"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"
)

var (
	procVirtualAlloc       = kernel32DLL.NewProc("VirtualAlloc")
	procVirtualFree        = kernel32DLL.NewProc("VirtualFree")
	windowsJailWriteTarget = flag.String("run-jail-write-target", "", "internal test flag for jailed child write check")
	windowsJailSecretFile  = flag.String("run-jail-secret-file", "", "internal test flag for jailed child read check")
	windowsJailCacheDir    = flag.String("run-jail-cache-dir", "", "internal test flag for jailed child granted cache dir")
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
		rw, _, err := procVirtualAlloc.Call(0, 4096, memCommit|memReserve, pageReadWrite)
		if rw == 0 {
			t.Fatalf("expected RW VirtualAlloc to succeed under ACG, got %v", err)
		}
		_, _, _ = procVirtualFree.Call(rw, 0, memRelease)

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
	// 1. Environment must not inherit host secrets — only Windows-synthesized
	// AppContainer vars (LOCALAPPDATA, TEMP, TMP) pointing into the isolated AC dir.
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(key) {
		case "LOCALAPPDATA", "TEMP", "TMP":
		default:
			t.Fatalf("unexpected inherited environment variable inside Windows AppContainer jail: %q", entry)
		}
	}
	if err := hardenProcess(); err != nil {
		t.Fatalf("hardenProcess inside windows jail failed: %v", err)
	}
	// 2. Job Object ACTIVE_PROCESS=1 must prevent spawning child processes.
	if err := exec.Command("cmd.exe", "/c", "echo", "escaped").Run(); err == nil {
		t.Fatal("expected child process spawn to fail inside Windows Job Object")
	}
	// 3. AppContainer (0 capabilities) must block writing to ungranted dirs.
	if err := os.WriteFile(*windowsJailWriteTarget, []byte("escaped"), 0o600); err == nil {
		t.Fatalf("expected write to %q to fail inside AppContainer", *windowsJailWriteTarget)
	}
	// 4. AppContainer (0 capabilities) must block reading ungranted host files.
	if *windowsJailSecretFile != "" {
		if _, err := os.ReadFile(*windowsJailSecretFile); err == nil {
			t.Fatalf("expected read of ungranted file %q to fail inside AppContainer", *windowsJailSecretFile)
		}
	}
	// 5. Granted read-only cache dir must be readable and NOT writable.
	if *windowsJailCacheDir != "" {
		data, err := os.ReadFile(filepath.Join(*windowsJailCacheDir, "entry.bin"))
		if err != nil || string(data) != "cached-aot" {
			t.Fatalf("expected read of granted cache file to succeed, got data=%q err=%v", data, err)
		}
		if err := os.WriteFile(filepath.Join(*windowsJailCacheDir, "evil.bin"), []byte("x"), 0o600); err == nil {
			t.Fatal("expected write to read-only granted cache dir to fail inside AppContainer")
		}
	}
	// 6. AppContainer (0 capabilities) must block outbound TCP networking.
	if conn, err := net.Dial("tcp", "127.0.0.1:1"); err == nil {
		_ = conn.Close()
		t.Fatal("expected TCP dial to fail inside 0-capability AppContainer")
	}
	// 7. ACG must block RWX allocation while allowing RW allocation.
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
	// 8. Verify Win32k + ExtensionPoint + DynamicCode mitigations are active.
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
	// Verify 64-bit struct layouts.
	if got := unsafe.Sizeof(jobObjectExtendedLimitInfo{}); got != 144 {
		t.Fatalf("expected jobObjectExtendedLimitInfo size 144, got %d", got)
	}
	if _, _, _, err := validateJailChildArgs([]string{"--jail"}); err == nil {
		t.Fatal("expected recursive --jail flag to be rejected")
	}

	ungrantedDir := t.TempDir()
	writeTarget := filepath.Join(ungrantedDir, "should-fail.txt")
	secretFile := filepath.Join(ungrantedDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatalf("write secretFile: %v", err)
	}
	cacheDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(cacheDir, "entry.bin"), []byte("cached-aot"), 0o600); err != nil {
		t.Fatalf("write cache entry: %v", err)
	}

	code, err := spawnJailedWindowsChild(
		os.Args[0],
		[]string{
			"-test.run=^TestWindowsJailContainmentChild$",
			"-run-jail-write-target=" + writeTarget,
			"-run-jail-secret-file=" + secretFile,
			"-run-jail-cache-dir=" + cacheDir,
		},
		cacheDir,
		false,
		false,
		false,
	)
	if err != nil {
		t.Fatalf("spawnJailedWindowsChild failed: %v", err)
	}
	if code != 0 {
		t.Fatalf("jailed Windows AppContainer child failed with exit code %d (0x%08x)", code, uint32(code))
	}
}
