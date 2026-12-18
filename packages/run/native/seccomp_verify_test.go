package main

import (
	"encoding/binary"
	"fmt"
	"testing"
)

const (
	seccompDataSize = 64
	bpfMaxInsns     = 4096

	auditArchI386 = 0x40000003 // AUDIT_ARCH_I386

	protNone  = 0x0
	protRead  = 0x1
	protWrite = 0x2
)

// seccompData mirrors Linux struct seccomp_data:
//
//	nr @ 0 (4 bytes)
//	arch @ 4 (4 bytes)
//	instruction_pointer @ 8 (8 bytes)
//	args[0..5] @ 16..63 (6 * 8 bytes)
type seccompData struct {
	nr                 uint32
	arch               uint32
	instructionPointer uint64
	args               [6]uint64
}

func (d seccompData) marshalLE() [seccompDataSize]byte {
	var buf [seccompDataSize]byte
	binary.LittleEndian.PutUint32(buf[0:4], d.nr)
	binary.LittleEndian.PutUint32(buf[4:8], d.arch)
	binary.LittleEndian.PutUint64(buf[8:16], d.instructionPointer)
	for i, arg := range d.args {
		off := 16 + i*8
		binary.LittleEndian.PutUint64(buf[off:off+8], arg)
	}
	return buf
}

// evalSeccompBPF executes a cBPF seccomp filter against little-endian
// struct seccomp_data (matching linux/amd64 and linux/arm64).
func evalSeccompBPF(prog []sockFilter, data seccompData) (uint32, error) {
	if len(prog) == 0 || len(prog) > bpfMaxInsns {
		return 0, fmt.Errorf("invalid program length %d", len(prog))
	}
	raw := data.marshalLE()
	var acc uint32
	pc := 0
	for steps := 0; steps < len(prog); steps++ {
		if pc < 0 || pc >= len(prog) {
			return 0, fmt.Errorf("pc %d out of bounds [0, %d)", pc, len(prog))
		}
		inst := prog[pc]
		switch inst.code {
		case bpfLD | bpfW | bpfABS:
			if inst.k >= seccompDataSize || inst.k%4 != 0 {
				return 0, fmt.Errorf("pc %d: unaligned or out-of-bounds seccomp_data offset %d", pc, inst.k)
			}
			acc = binary.LittleEndian.Uint32(raw[inst.k : inst.k+4])
			pc++
		case bpfALU | bpfAND | bpfK:
			acc &= inst.k
			pc++
		case bpfJMP | bpfJEQ | bpfK:
			if acc == inst.k {
				pc += 1 + int(inst.jt)
			} else {
				pc += 1 + int(inst.jf)
			}
		case bpfJMP | bpfJSET | bpfK:
			if acc&inst.k != 0 {
				pc += 1 + int(inst.jt)
			} else {
				pc += 1 + int(inst.jf)
			}
		case bpfRET | bpfK:
			return inst.k, nil
		default:
			return 0, fmt.Errorf("pc %d: unsupported BPF opcode 0x%04x", pc, inst.code)
		}
	}
	return 0, fmt.Errorf("program did not terminate in %d steps", len(prog))
}

// verifySeccompProgramStatic validates Linux seccomp cBPF invariants:
//   - non-empty and within BPF_MAXINSNS
//   - every seccomp_data load is 4-byte aligned and within 64 bytes
//   - all jump targets are strictly forward and within program bounds
//   - every reachable path terminates in BPF_RET
//   - no unreachable instructions
func verifySeccompProgramStatic(prog []sockFilter) error {
	if len(prog) == 0 || len(prog) > bpfMaxInsns {
		return fmt.Errorf("invalid program length %d", len(prog))
	}
	if prog[len(prog)-1].code != bpfRET|bpfK {
		return fmt.Errorf("last instruction (pc %d) must be BPF_RET, got 0x%04x", len(prog)-1, prog[len(prog)-1].code)
	}

	edges := make([][]int, len(prog))
	for pc, inst := range prog {
		switch inst.code {
		case bpfLD | bpfW | bpfABS:
			if inst.k >= seccompDataSize || inst.k%4 != 0 {
				return fmt.Errorf("pc %d: invalid seccomp_data load offset %d", pc, inst.k)
			}
			next := pc + 1
			if next >= len(prog) {
				return fmt.Errorf("pc %d: fallthrough past end of program", pc)
			}
			edges[pc] = []int{next}
		case bpfALU | bpfAND | bpfK:
			next := pc + 1
			if next >= len(prog) {
				return fmt.Errorf("pc %d: fallthrough past end of program", pc)
			}
			edges[pc] = []int{next}
		case bpfJMP | bpfJEQ | bpfK, bpfJMP | bpfJSET | bpfK:
			jtTarget := pc + 1 + int(inst.jt)
			jfTarget := pc + 1 + int(inst.jf)
			if jtTarget <= pc || jtTarget >= len(prog) {
				return fmt.Errorf("pc %d: jt target %d out of forward bounds (%d, %d)", pc, jtTarget, pc, len(prog))
			}
			if jfTarget <= pc || jfTarget >= len(prog) {
				return fmt.Errorf("pc %d: jf target %d out of forward bounds (%d, %d)", pc, jfTarget, pc, len(prog))
			}
			edges[pc] = []int{jtTarget, jfTarget}
		case bpfRET | bpfK:
			// Terminal instruction.
		default:
			return fmt.Errorf("pc %d: unsupported BPF opcode 0x%04x", pc, inst.code)
		}
	}

	// Mark all instructions reachable from pc 0.
	reachable := make([]bool, len(prog))
	queue := []int{0}
	reachable[0] = true
	for len(queue) > 0 {
		pc := queue[0]
		queue = queue[1:]
		for _, next := range edges[pc] {
			if !reachable[next] {
				reachable[next] = true
				queue = append(queue, next)
			}
		}
	}
	for pc, ok := range reachable {
		if !ok {
			return fmt.Errorf("pc %d is unreachable", pc)
		}
	}

	// Because all edges are strictly forward, verify bottom-up that every
	// reachable path terminates in BPF_RET.
	terminates := make([]bool, len(prog))
	for pc := len(prog) - 1; pc >= 0; pc-- {
		if prog[pc].code == bpfRET|bpfK {
			terminates[pc] = true
			continue
		}
		if len(edges[pc]) == 0 {
			return fmt.Errorf("pc %d has no successors and is not BPF_RET", pc)
		}
		allTerminate := true
		for _, next := range edges[pc] {
			if !terminates[next] {
				allTerminate = false
				break
			}
		}
		terminates[pc] = allTerminate
	}
	for pc := range prog {
		if reachable[pc] && !terminates[pc] {
			return fmt.Errorf("reachable pc %d does not terminate in BPF_RET", pc)
		}
	}
	return nil
}

func allSeccompSpecs() []seccompArchSpec {
	return []seccompArchSpec{
		seccompSpecAMD64(),
		seccompSpecARM64(),
	}
}

const testSelfPid uint32 = 4242

func verifyTgkillAndCloneRestrictions(t *testing.T, spec seccompArchSpec, prog []sockFilter, selfPid uint32) {
	t.Helper()
	// tgkill: ONLY args[0] == selfPid (with upper 32 bits == 0) is allowed.
	tgkillCases := []struct {
		name string
		tgid uint64
		want uint32
	}{
		{"self_pid", uint64(selfPid), seccompRetAllow},
		{"pid_1", 1, seccompRetEperm},
		{"host_parent_pid", uint64(selfPid - 1), seccompRetEperm},
		{"other_pid", uint64(selfPid + 1), seccompRetEperm},
		{"pid_0", 0, seccompRetEperm},
		{"high_bits_with_self_pid", (uint64(1) << 32) | uint64(selfPid), seccompRetEperm},
	}
	for _, tc := range tgkillCases {
		got, err := evalSeccompBPF(prog, seccompData{
			nr:   spec.sysTgkill,
			arch: spec.auditArch,
			args: [6]uint64{tc.tgid, uint64(selfPid), 0},
		})
		if err != nil {
			t.Fatalf("tgkill(%s): eval failed: %v", tc.name, err)
		}
		if got != tc.want {
			t.Fatalf("tgkill(%s, tgid=0x%x): got 0x%x, want 0x%x", tc.name, tc.tgid, got, tc.want)
		}
	}

	// tkill must be denied unconditionally.
	tkillNr := uint32(amd64SysTkill)
	if spec.auditArch == auditArchAArch64 {
		tkillNr = arm64SysTkill
	}
	if got, err := evalSeccompBPF(prog, seccompData{
		nr:   tkillNr,
		arch: spec.auditArch,
		args: [6]uint64{uint64(selfPid), 0},
	}); err != nil || got != seccompRetEperm {
		t.Fatalf("tkill: got (0x%x, %v), want EPERM", got, err)
	}

	// clone: ONLY in-process thread creation (CLONE_VM|CLONE_SIGHAND|CLONE_THREAD,
	// no CLONE_NEW* bits, upper 32 bits == 0) is allowed.
	goThreadFlags := uint64(0x00050f00) // VM|FS|FILES|SIGHAND|SYSVSEM|THREAD
	cloneCases := []struct {
		name  string
		flags uint64
		want  uint32
	}{
		{"go_thread_flags", goThreadFlags, seccompRetAllow},
		{"glibc_thread_flags", goThreadFlags | 0x00380000, seccompRetAllow},
		{"fork_sigchld", 17, seccompRetEperm},
		{"vfork_flags", 0x00004100, seccompRetEperm},
		{"missing_clone_thread", 0x00000f00, seccompRetEperm},
		{"missing_clone_vm", 0x00010800, seccompRetEperm},
		{"with_clone_newuser", goThreadFlags | 0x10000000, seccompRetEperm},
		{"with_clone_newpid", goThreadFlags | 0x20000000, seccompRetEperm},
		{"with_clone_newnet", goThreadFlags | 0x40000000, seccompRetEperm},
		{"with_clone_newns", goThreadFlags | 0x00020000, seccompRetEperm},
		{"high_bits_with_thread_flags", (uint64(1) << 32) | goThreadFlags, seccompRetEperm},
	}
	for _, tc := range cloneCases {
		got, err := evalSeccompBPF(prog, seccompData{
			nr:   spec.sysClone,
			arch: spec.auditArch,
			args: [6]uint64{tc.flags},
		})
		if err != nil {
			t.Fatalf("clone(%s): eval failed: %v", tc.name, err)
		}
		if got != tc.want {
			t.Fatalf("clone(%s, flags=0x%x): got 0x%x, want 0x%x", tc.name, tc.flags, got, tc.want)
		}
	}
}

func TestSeccompBPFStaticVerification(t *testing.T) {
	for _, spec := range allSeccompSpecs() {
		t.Run(spec.name, func(t *testing.T) {
			prog := buildSeccompProgramForSpec(spec, testSelfPid)
			if err := verifySeccompProgramStatic(prog); err != nil {
				t.Fatalf("static BPF verification failed: %v", err)
			}

			// Verify instructions 0-2 enforce the exact architecture check.
			wantHeader := []sockFilter{
				{code: bpfLD | bpfW | bpfABS, k: 4},
				{code: bpfJMP | bpfJEQ | bpfK, jt: 1, jf: 0, k: spec.auditArch},
				{code: bpfRET | bpfK, k: seccompRetKillProcess},
			}
			for i, want := range wantHeader {
				if prog[i] != want {
					t.Fatalf("instruction %d = %+v, want %+v", i, prog[i], want)
				}
			}

			// Verify no duplicate syscall numbers and that mmap/mprotect are not
			// duplicated in the generic allowlist.
			seen := make(map[uint32]int, len(spec.allowed))
			for i, nr := range spec.allowed {
				if prev, dup := seen[nr]; dup {
					t.Fatalf("duplicate syscall number %d at indices %d and %d", nr, prev, i)
				}
				seen[nr] = i
				if nr == spec.sysMmap || nr == spec.sysMprotect || nr == spec.sysTgkill || nr == spec.sysClone {
					t.Fatalf("syscall %d must be handled only by argument check, not generic allowlist", nr)
				}
			}
		})
	}
}

func TestSeccompBPFArchitectureCheck(t *testing.T) {
	for _, spec := range allSeccompSpecs() {
		t.Run(spec.name, func(t *testing.T) {
			prog := buildSeccompProgramForSpec(spec, testSelfPid)
			otherArch := uint32(auditArchAArch64)
			if spec.auditArch == auditArchAArch64 {
				otherArch = auditArchX8664
			}
			mismatchedArches := []struct {
				name string
				arch uint32
			}{
				{"i386", auditArchI386},
				{"swapped_64bit", otherArch},
				{"zero", 0},
				{"invalid_max", 0xffffffff},
			}
			for _, tc := range mismatchedArches {
				// Even with an otherwise allowed syscall number (spec.allowed[0]),
				// mismatched arch must kill the process.
				got, err := evalSeccompBPF(prog, seccompData{
					nr:   spec.allowed[0],
					arch: tc.arch,
				})
				if err != nil {
					t.Fatalf("arch %s: eval failed: %v", tc.name, err)
				}
				if got != seccompRetKillProcess {
					t.Fatalf("arch %s (0x%x): got action 0x%x, want KILL_PROCESS (0x%x)", tc.name, tc.arch, got, seccompRetKillProcess)
				}
			}
		})
	}
}

func TestSeccompBPFWXEnforcement(t *testing.T) {
	for _, spec := range allSeccompSpecs() {
		t.Run(spec.name, func(t *testing.T) {
			prog := buildSeccompProgramForSpec(spec, testSelfPid)
			verifyTgkillAndCloneRestrictions(t, spec, prog, testSelfPid)
			syscalls := []struct {
				name string
				nr   uint32
			}{
				{"mmap", spec.sysMmap},
				{"mprotect", spec.sysMprotect},
			}
			cases := []struct {
				name string
				prot uint64
				want uint32
			}{
				{"PROT_NONE", protNone, seccompRetAllow},
				{"PROT_READ", protRead, seccompRetAllow},
				{"PROT_WRITE", protWrite, seccompRetAllow},
				{"PROT_READ|PROT_WRITE", protRead | protWrite, seccompRetAllow},
				{"PROT_EXEC", protExec, seccompRetEperm},
				{"PROT_READ|PROT_EXEC", protRead | protExec, seccompRetEperm},
				{"PROT_WRITE|PROT_EXEC", protWrite | protExec, seccompRetEperm},
				{"PROT_READ|PROT_WRITE|PROT_EXEC", protRead | protWrite | protExec, seccompRetEperm},
				{"high_bit_32_only", uint64(1) << 32, seccompRetEperm},
				{"high_bit_32_with_RW", (uint64(1) << 32) | protRead | protWrite, seccompRetEperm},
				{"high_bit_63_with_RW", (uint64(1) << 63) | protRead | protWrite, seccompRetEperm},
				{"high_bits_all_ones", 0xffffffff00000000, seccompRetEperm},
				{"high_bits_and_PROT_EXEC", (uint64(1) << 32) | protExec, seccompRetEperm},
			}
			for _, sc := range syscalls {
				for _, tc := range cases {
					got, err := evalSeccompBPF(prog, seccompData{
						nr:                 sc.nr,
						arch:               spec.auditArch,
						instructionPointer: 0xdeadbeefcafe1234,
						args:               [6]uint64{0x1000, 4096, tc.prot, 0x22, ^uint64(0), 0},
					})
					if err != nil {
						t.Fatalf("%s(%s): eval failed: %v", sc.name, tc.name, err)
					}
					if got != tc.want {
						t.Fatalf("%s(%s, prot=0x%x): got 0x%x, want 0x%x", sc.name, tc.name, tc.prot, got, tc.want)
					}
				}
			}
		})
	}
}

func TestSeccompBPFDangerousSyscallsDenied(t *testing.T) {
	type namedSyscall struct {
		name string
		nr   uint32
	}
	dangerous := map[string][]namedSyscall{
		"linux/amd64": {
			{"openat", 257},
			{"execve", 59},
			{"execveat", 322},
			{"socket", 41},
			{"connect", 42},
			{"io_uring_setup", 425},
			{"bpf", 321},
			{"ptrace", 101},
			{"clone3", 435},
			{"unshare", 272},
			{"setns", 308},
			{"mount", 165},
			{"memfd_create", 319},
			{"unknown_high", 999},
			{"unknown_max", 0xffffffff},
		},
		"linux/arm64": {
			{"openat", 56},
			{"execve", 221},
			{"execveat", 281},
			{"socket", 198},
			{"connect", 203},
			{"io_uring_setup", 425},
			{"bpf", 280},
			{"ptrace", 117},
			{"clone3", 435},
			{"unshare", 97},
			{"setns", 268},
			{"mount", 40},
			{"memfd_create", 279},
			{"unknown_high", 999},
			{"unknown_max", 0xffffffff},
		},
	}

	for _, spec := range allSeccompSpecs() {
		t.Run(spec.name, func(t *testing.T) {
			prog := buildSeccompProgramForSpec(spec, testSelfPid)
			cases, ok := dangerous[spec.name]
			if !ok {
				t.Fatalf("missing dangerous syscall table for %s", spec.name)
			}
			for _, sc := range cases {
				got, err := evalSeccompBPF(prog, seccompData{
					nr:   sc.nr,
					arch: spec.auditArch,
				})
				if err != nil {
					t.Fatalf("%s (%d): eval failed: %v", sc.name, sc.nr, err)
				}
				if got != seccompRetEperm {
					t.Fatalf("%s (%d): got action 0x%x, want EPERM (0x%x)", sc.name, sc.nr, got, seccompRetEperm)
				}
			}
		})
	}
}

func TestSeccompBPFRequiredSyscallsAllowed(t *testing.T) {
	type namedSyscall struct {
		name string
		nr   uint32
		args [6]uint64
	}
	required := map[string][]namedSyscall{
		"linux/amd64": {
			{name: "read", nr: amd64SysRead},
			{name: "write", nr: amd64SysWrite},
			{name: "futex", nr: amd64SysFutex},
			{name: "rt_sigreturn", nr: amd64SysRtSigreturn},
			{name: "exit_group", nr: amd64SysExitGroup},
			{name: "clock_gettime", nr: amd64SysClockGettime},
			{name: "nanosleep", nr: amd64SysNanosleep},
			{name: "epoll_pwait", nr: amd64SysEpollPwait},
			{name: "mmap_rw", nr: amd64SysMmap, args: [6]uint64{0, 4096, protRead | protWrite}},
		},
		"linux/arm64": {
			{name: "read", nr: arm64SysRead},
			{name: "write", nr: arm64SysWrite},
			{name: "futex", nr: arm64SysFutex},
			{name: "rt_sigreturn", nr: arm64SysRtSigreturn},
			{name: "exit_group", nr: arm64SysExitGroup},
			{name: "clock_gettime", nr: arm64SysClockGettime},
			{name: "nanosleep", nr: arm64SysNanosleep},
			{name: "epoll_pwait", nr: arm64SysEpollPwait},
			{name: "mmap_rw", nr: arm64SysMmap, args: [6]uint64{0, 4096, protRead | protWrite}},
		},
	}

	for _, spec := range allSeccompSpecs() {
		t.Run(spec.name, func(t *testing.T) {
			prog := buildSeccompProgramForSpec(spec, testSelfPid)
			cases, ok := required[spec.name]
			if !ok {
				t.Fatalf("missing required syscall table for %s", spec.name)
			}
			for _, sc := range cases {
				got, err := evalSeccompBPF(prog, seccompData{
					nr:   sc.nr,
					arch: spec.auditArch,
					args: sc.args,
				})
				if err != nil {
					t.Fatalf("%s (%d): eval failed: %v", sc.name, sc.nr, err)
				}
				if got != seccompRetAllow {
					t.Fatalf("%s (%d): got action 0x%x, want ALLOW (0x%x)", sc.name, sc.nr, got, seccompRetAllow)
				}
			}

			// Every entry in spec.allowed must evaluate to ALLOW.
			for _, nr := range spec.allowed {
				got, err := evalSeccompBPF(prog, seccompData{
					nr:   nr,
					arch: spec.auditArch,
				})
				if err != nil {
					t.Fatalf("allowed syscall %d: eval failed: %v", nr, err)
				}
				if got != seccompRetAllow {
					t.Fatalf("allowed syscall %d: got action 0x%x, want ALLOW (0x%x)", nr, got, seccompRetAllow)
				}
			}
		})
	}
}

func TestOuterSeccompBPFVerification(t *testing.T) {
	for _, spec := range allSeccompSpecs() {
		t.Run(spec.name, func(t *testing.T) {
			prog := buildOuterSeccompProgramForSpec(spec, testSelfPid)
			if err := verifySeccompProgramStatic(prog); err != nil {
				t.Fatalf("static verification failed: %v", err)
			}
			verifyTgkillAndCloneRestrictions(t, spec, prog, testSelfPid)

			// Architecture guard in instructions 0..2 kills on mismatch.
			for _, badArch := range []uint32{0x40000003, 0, 0xffffffff} {
				got, err := evalSeccompBPF(prog, seccompData{nr: 0, arch: badArch})
				if err != nil {
					t.Fatalf("badArch 0x%x: eval failed: %v", badArch, err)
				}
				if got != seccompRetKillProcess {
					t.Fatalf("badArch 0x%x: got 0x%x, want KILL_PROCESS (0x%x)", badArch, got, seccompRetKillProcess)
				}
			}

			// On x86_64, x32 ABI syscalls (bit 30 set) must be killed.
			if spec.rejectX32 {
				for _, nr := range []uint32{0, 41, 59, 321, 425} {
					got, err := evalSeccompBPF(prog, seccompData{
						nr:   nr | x32SyscallBit,
						arch: spec.auditArch,
					})
					if err != nil {
						t.Fatalf("x32 nr %d: eval failed: %v", nr, err)
					}
					if got != seccompRetKillProcess {
						t.Fatalf("x32 nr %d: got 0x%x, want KILL_PROCESS", nr, got)
					}
				}
			}

			// Verify no duplicates and every outerDenied syscall returns EPERM.
			seen := make(map[uint32]bool, len(spec.outerDenied))
			for _, nr := range spec.outerDenied {
				if seen[nr] {
					t.Fatalf("duplicate outerDenied syscall %d", nr)
				}
				seen[nr] = true
				got, err := evalSeccompBPF(prog, seccompData{nr: nr, arch: spec.auditArch})
				if err != nil {
					t.Fatalf("outerDenied %d: eval failed: %v", nr, err)
				}
				if got != seccompRetEperm {
					t.Fatalf("outerDenied %d: got 0x%x, want EPERM", nr, got)
				}
			}

			// Startup syscalls (read, write, mmap, close) must be allowed by outer filter.
			for _, nr := range spec.allowed {
				if seen[nr] {
					t.Fatalf("allowed steady-state syscall %d is unexpectedly in outerDenied", nr)
				}
				got, err := evalSeccompBPF(prog, seccompData{nr: nr, arch: spec.auditArch})
				if err != nil {
					t.Fatalf("startup syscall %d: eval failed: %v", nr, err)
				}
				if got != seccompRetAllow {
					t.Fatalf("startup syscall %d: got 0x%x, want ALLOW", nr, got)
				}
			}
		})
	}
}
