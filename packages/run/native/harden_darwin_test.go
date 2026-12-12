//go:build darwin

package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func buildTestSeatbeltProfile(exePath, cacheDir string, writableCache bool) ([]string, error) {
	realExe, err := filepath.EvalSymlinks(exePath)
	if err != nil {
		return nil, err
	}
	realCache, err := filepath.EvalSymlinks(cacheDir)
	if err != nil {
		return nil, err
	}
	sysPaths := []string{
		"/usr/lib",
		"/System/Library/dyld",
		"/System/Cryptexes/OS",
		"/System/Volumes/Preboot/Cryptexes/OS",
	}
	if runtime.GOARCH == "amd64" {
		sysPaths = append(sysPaths,
			"/System/Cryptexes/Rosetta",
			"/System/Volumes/Preboot/Cryptexes/Rosetta",
		)
	}
	ancestors := map[string]struct{}{}
	addAncestors := func(p string) {
		for cur := filepath.Dir(p); cur != "/" && cur != "."; cur = filepath.Dir(cur) {
			ancestors[cur] = struct{}{}
		}
	}
	addAncestors(realExe)
	addAncestors(realCache)
	for _, p := range sysPaths {
		addAncestors(p)
	}

	var sb strings.Builder
	sb.WriteString("(version 1)\n(deny default)\n")
	sb.WriteString("(allow process-exec (literal (param \"EXE\")))\n")
	sb.WriteString("(allow file-read* (literal (param \"EXE\")))\n")
	sb.WriteString("(allow file-map-executable (literal (param \"EXE\")))\n")
	sb.WriteString("(allow file-read* (subpath (param \"CACHE\")))\n")
	if writableCache {
		sb.WriteString("(allow file-write* (subpath (param \"CACHE\")))\n")
	}
	sb.WriteString("(allow file-read* (literal \"/\"))\n")
	args := []string{"-D", "EXE=" + realExe, "-D", "CACHE=" + realCache}
	idx := 0
	for dir := range ancestors {
		key := fmt.Sprintf("A%d", idx)
		idx++
		args = append(args, "-D", key+"="+dir)
		fmt.Fprintf(&sb, "(allow file-read-metadata (literal (param %q)))\n", key)
	}
	for _, sysPath := range sysPaths {
		fmt.Fprintf(&sb, "(allow file-read* (subpath %q))\n", sysPath)
		fmt.Fprintf(&sb, "(allow file-map-executable (subpath %q))\n", sysPath)
	}
	sb.WriteString(`(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.busfrequency")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cacheconfig")
  (sysctl-name "hw.cachelinesize")
  (sysctl-name "hw.cachesize")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cpusubtype")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.l1dcachesize")
  (sysctl-name "hw.l1icachesize")
  (sysctl-name "hw.l2cachesize")
  (sysctl-name "hw.l3cachesize")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.model")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.packages")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.pagesize32")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name "hw.tbfrequency")
  (sysctl-name-prefix "hw.optional.")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.version")
  (sysctl-name "machdep.cpu.brand_string")
  (sysctl-name-prefix "machdep.cpu.features")
  (sysctl-name "security.mac.sandbox.sentinel")
  (sysctl-name "vm.pagesize"))
`)
	args = append(args, "-p", sb.String(), realExe)
	return args, nil
}

func TestDarwinHardenProcessRlimits(t *testing.T) {
	if os.Getenv("RUN_DARWIN_HARDEN_HELPER") == "1" {
		if err := hardenProcess(); err != nil {
			t.Fatalf("hardenProcess failed: %v", err)
		}
		for _, r := range []int{syscall.RLIMIT_CORE, syscall.RLIMIT_FSIZE} {
			var lim syscall.Rlimit
			if err := syscall.Getrlimit(r, &lim); err != nil {
				t.Fatalf("getrlimit %d: %v", r, err)
			}
			if lim.Cur != 0 || lim.Max != 0 {
				t.Fatalf("expected 0 limit for %d, got %+v", r, lim)
			}
		}
		var nofile syscall.Rlimit
		if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &nofile); err != nil {
			t.Fatalf("getrlimit NOFILE: %v", err)
		}
		if nofile.Cur > 64 || nofile.Max > 64 {
			t.Fatalf("expected NOFILE <= 64, got %+v", nofile)
		}
		return
	}

	cmd := exec.Command(os.Args[0], "-test.run=^TestDarwinHardenProcessRlimits$")
	cmd.Env = append(os.Environ(), "RUN_DARWIN_HARDEN_HELPER=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("darwin harden helper failed: %v\n%s", err, out)
	}
}

func TestDarwinSeatbeltEnforcement(t *testing.T) {
	if os.Getenv("RUN_DARWIN_SEATBELT_HELPER") == "1" {
		cacheDir := os.Getenv("RUN_TEST_CACHE_DIR")
		if err := hardenProcess(); err != nil {
			t.Fatalf("hardenProcess inside seatbelt failed: %v", err)
		}
		// Reading the bound cache directory must succeed.
		if _, err := os.ReadDir(cacheDir); err != nil {
			t.Fatalf("expected ReadDir(%q) to succeed: %v", cacheDir, err)
		}
		// Writing into read-only cacheDir must fail with EPERM.
		if err := os.WriteFile(filepath.Join(cacheDir, "evil"), []byte("x"), 0o600); !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected EPERM writing to read-only cacheDir, got %v", err)
		}
		// Reading /etc/passwd and stating it must fail with EPERM.
		if _, err := os.ReadFile("/etc/passwd"); !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected EPERM reading /etc/passwd, got %v", err)
		}
		if _, err := os.Stat("/etc/passwd"); !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected EPERM stating /etc/passwd, got %v", err)
		}
		// Outbound TCP must fail with EPERM.
		if conn, err := net.Dial("tcp", "127.0.0.1:1"); err == nil {
			_ = conn.Close()
			t.Fatal("expected TCP dial to fail inside Seatbelt")
		} else if !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected EPERM on TCP dial, got %v", err)
		}
		// Unix socket connect must fail with EPERM.
		if conn, err := net.Dial("unix", "/var/run/syslog"); err == nil {
			_ = conn.Close()
			t.Fatal("expected unix dial to fail inside Seatbelt")
		} else if !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected EPERM on unix dial, got %v", err)
		}
		// ForkExec must fail with EPERM.
		if _, err := syscall.ForkExec("/usr/bin/true", []string{"/usr/bin/true"}, nil); !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected EPERM on ForkExec, got %v", err)
		}
		// Process-table sysctl enumeration (kern.proc.all) must fail with EPERM.
		if _, err := syscall.Sysctl("kern.proc.all"); !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected EPERM on sysctl(kern.proc.all), got %v", err)
		}
		return
	}

	// Probe whether this test runner itself is already inside a Seatbelt sandbox.
	probe := exec.Command("/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny network*)", "/usr/bin/true")
	if out, err := probe.CombinedOutput(); err != nil {
		if strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
			t.Skip("test host is already inside a Seatbelt sandbox; skipping nested sandbox-exec probe")
		}
		t.Fatalf("sandbox-exec probe failed unexpectedly: %v\n%s", err, out)
	}

	cacheDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("EvalSymlinks(TempDir): %v", err)
	}
	args, err := buildTestSeatbeltProfile(os.Args[0], cacheDir, false)
	if err != nil {
		t.Fatalf("buildTestSeatbeltProfile: %v", err)
	}
	args = append(args, "-test.run=^TestDarwinSeatbeltEnforcement$")
	cmd := exec.Command("/usr/bin/sandbox-exec", args...)
	cmd.Env = []string{
		"RUN_DARWIN_SEATBELT_HELPER=1",
		"RUN_TEST_CACHE_DIR=" + cacheDir,
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("seatbelt enforcement helper failed: %v\n%s", err, out)
	}
}

func TestDarwinNestedSeatbeltExitCode71(t *testing.T) {
	probe := exec.Command("/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny network*)", "/usr/bin/true")
	if out, err := probe.CombinedOutput(); err != nil {
		if strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
			t.Skip("test host is already inside a Seatbelt sandbox")
		}
		t.Fatalf("sandbox-exec probe failed: %v\n%s", err, out)
	}

	cmd := exec.Command(
		"/usr/bin/sandbox-exec",
		"-p", "(version 1)(allow default)(deny network*)",
		"/usr/bin/sandbox-exec",
		"-p", "(version 1)(allow default)(deny file-write*)",
		"/usr/bin/true",
	)
	out, err := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 71 {
		t.Fatalf("expected exit code 71 on nested sandbox-exec, got err=%v out=%q", err, out)
	}
	if !strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
		t.Fatalf("expected sandbox_apply diagnostic, got %q", out)
	}
}
