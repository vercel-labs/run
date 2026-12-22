package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sync/atomic"
	"testing"
	"time"
)

// Minimal valid WebAssembly binary modules hand-assembled to keep tests
// zero-dependency and completely deterministic.

// (module
//
//	(func (export "add") (param i32 i32) (result i32)
//	  local.get 0
//	  local.get 1
//	  i32.add))
var wasmAddI32 = []byte{
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
	0x03, 0x02, 0x01, 0x00,
	0x07, 0x07, 0x01, 0x03, 'a', 'd', 'd', 0x00, 0x00,
	0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
}

// (module
//
//	(func (export "add64") (param i64 i64) (result i64)
//	  local.get 0
//	  local.get 1
//	  i64.add))
var wasmAddI64 = []byte{
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x07, 0x01, 0x60, 0x02, 0x7e, 0x7e, 0x01, 0x7e,
	0x03, 0x02, 0x01, 0x00,
	0x07, 0x09, 0x01, 0x05, 'a', 'd', 'd', '6', '4', 0x00, 0x00,
	0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x7c, 0x0b,
}

// (module
//
//	(func (export "spin")
//	  (loop (br 0))))
var wasmInfiniteLoop = []byte{
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
	0x03, 0x02, 0x01, 0x00,
	0x07, 0x08, 0x01, 0x04, 's', 'p', 'i', 'n', 0x00, 0x00,
	0x0a, 0x09, 0x01, 0x07, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b,
}

// (module
//
//	(func (export "trap")
//	  unreachable))
var wasmTrapUnreachable = []byte{
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
	0x03, 0x02, 0x01, 0x00,
	0x07, 0x08, 0x01, 0x04, 't', 'r', 'a', 'p', 0x00, 0x00,
	0x0a, 0x05, 0x01, 0x03, 0x00, 0x00, 0x0b,
}

// (module
//
//	(memory (export "memory") 512) ;; 32 MiB initial memory
//	(func (export "_start")))
var wasmLargeMemory = []byte{
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
	0x03, 0x02, 0x01, 0x00,
	0x05, 0x04, 0x01, 0x00, 0x80, 0x04, // min=512 pages (LEB128 0x80 0x04)
	0x07, 0x13, 0x02,
	0x06, 'm', 'e', 'm', 'o', 'r', 'y', 0x02, 0x00,
	0x06, '_', 's', 't', 'a', 'r', 't', 0x00, 0x00,
	0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
}

// (module
//
//	(import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
//	(import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
//	(memory (export "memory") 1)
//	(data (i32.const 8) "hello wasm\n")
//	(func (export "_start")
//	  (i32.store (i32.const 0) (i32.const 8))
//	  (i32.store (i32.const 4) (i32.const 11))
//	  (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 32)))
//	  (call $proc_exit (i32.const 7))))
var wasmWasiHelloExit7 = []byte{
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	// Type section: type 0 = (i32,i32,i32,i32)->(i32), type 1 = (i32)->(), type 2 = ()->()
	0x01, 0x10, 0x03,
	0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
	0x60, 0x01, 0x7f, 0x00,
	0x60, 0x00, 0x00,
	// Import section: wasi_snapshot_preview1.fd_write (func 0), wasi_snapshot_preview1.proc_exit (func 1)
	0x02, 0x46, 0x02,
	0x16, 'w', 'a', 's', 'i', '_', 's', 'n', 'a', 'p', 's', 'h', 'o', 't', '_', 'p', 'r', 'e', 'v', 'i', 'e', 'w', '1',
	0x08, 'f', 'd', '_', 'w', 'r', 'i', 't', 'e', 0x00, 0x00,
	0x16, 'w', 'a', 's', 'i', '_', 's', 'n', 'a', 'p', 's', 'h', 'o', 't', '_', 'p', 'r', 'e', 'v', 'i', 'e', 'w', '1',
	0x09, 'p', 'r', 'o', 'c', '_', 'e', 'x', 'i', 't', 0x00, 0x01,
	// Function section: func 2 has type 2
	0x03, 0x02, 0x01, 0x02,
	// Memory section: 1 page
	0x05, 0x03, 0x01, 0x00, 0x01,
	// Export section: memory, _start
	0x07, 0x13, 0x02,
	0x06, 'm', 'e', 'm', 'o', 'r', 'y', 0x02, 0x00,
	0x06, '_', 's', 't', 'a', 'r', 't', 0x00, 0x02,
	// Code section: 1 body of 31 bytes (1 local-count + 7 + 7 + 11 + 4 + 1 end)
	0x0a, 0x21, 0x01, 0x1f, 0x00,
	0x41, 0x00, 0x41, 0x08, 0x36, 0x02, 0x00, // i32.store(0, 8)
	0x41, 0x04, 0x41, 0x0b, 0x36, 0x02, 0x00, // i32.store(4, 11)
	0x41, 0x01, 0x41, 0x00, 0x41, 0x01, 0x41, 0x20, 0x10, 0x00, 0x1a, // drop(fd_write(1, 0, 1, 32))
	0x41, 0x07, 0x10, 0x01, // proc_exit(7)
	0x0b,
	// Data section: memory 0, offset 8, "hello wasm\n"
	0x0b, 0x11, 0x01, 0x00, 0x41, 0x08, 0x0b, 0x0b, 'h', 'e', 'l', 'l', 'o', ' ', 'w', 'a', 's', 'm', '\n',
}

func runServeWasmTest(t *testing.T, msg fields, cancelAfter time.Duration) []fields {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()

	var guard atomic.Bool
	done := make(chan error, 1)
	go func() {
		err := serveWasm(inR, outW, serveConfig{
			sandboxed:      false,
			enforceOneShot: true,
			oneShotGuard:   &guard,
		})
		_ = outW.Close()
		done <- err
	}()

	writeFrame := func(f fields) {
		b := encode(f)
		if err := binary.Write(inW, binary.BigEndian, uint32(len(b))); err != nil {
			t.Fatalf("write len: %v", err)
		}
		if _, err := inW.Write(b); err != nil {
			t.Fatalf("write body: %v", err)
		}
	}

	writeFrame(msg)

	if cancelAfter > 0 {
		go func() {
			time.Sleep(cancelAfter)
			b := encode(fields{
				"type":         "cancel",
				"invocationId": msg["invocationId"],
				"sentinel":     msg["sentinel"],
				"frameSeq":     2,
			})
			_ = binary.Write(inW, binary.BigEndian, uint32(len(b)))
			_, _ = inW.Write(b)
		}()
	}

	var frames []fields
	for {
		var hdr [4]byte
		if _, err := io.ReadFull(outR, hdr[:]); err != nil {
			if err == io.EOF {
				break
			}
			t.Fatalf("read hdr: %v", err)
		}
		n := binary.BigEndian.Uint32(hdr[:])
		body := make([]byte, n)
		if _, err := io.ReadFull(outR, body); err != nil {
			t.Fatalf("read body: %v", err)
		}
		var f fields
		if err := json.Unmarshal(body, &f); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		frames = append(frames, f)
		if f["type"] == "ready" {
			break
		}
	}
	_ = inW.Close()
	if err := <-done; err != nil {
		t.Fatalf("serveWasm error: %v", err)
	}
	return frames
}

func baseWasmMessage(wasm []byte) fields {
	return fields{
		"type":         "wasm-run",
		"invocationId": "wasm-test-1",
		"sentinel":     "0123456789abcdef0123456789abcdef",
		"frameSeq":     1,
		"wasmBase64":   base64.StdEncoding.EncodeToString(wasm),
		"options": fields{
			"timeoutMs":        5000,
			"memoryLimitBytes": 16 << 20,
			"maxModuleBytes":   16 << 20,
			"maxStdoutBytes":   1 << 20,
			"maxStderrBytes":   1 << 20,
			"maxStdinBytes":    4 << 20,
			"maxFileBytes":     16 << 20,
		},
	}
}

func TestWasmExportedFunctions(t *testing.T) {
	t.Run("i32 add via untyped number bits", func(t *testing.T) {
		msg := baseWasmMessage(wasmAddI32)
		msg["exportName"] = "add"
		msg["functionArgs"] = []wasmValueWire{
			{Type: "number", Bits: fmt.Sprintf("%016x", math.Float64bits(20))},
			{Type: "number", Bits: fmt.Sprintf("%016x", math.Float64bits(22))},
		}
		frames := runServeWasmTest(t, msg, 0)
		if len(frames) != 3 || frames[0]["type"] != "started" || frames[1]["type"] != "wasm-result" || frames[2]["type"] != "ready" {
			t.Fatalf("unexpected frames: %#v", frames)
		}
		res := frames[1]
		if res["success"] != true || res["frameSeq"] != float64(2) {
			t.Fatalf("unexpected result: %#v", res)
		}
		vals := res["values"].([]any)
		val0 := vals[0].(map[string]any)
		if val0["type"] != "i32" || val0["bits"] != fmt.Sprintf("%016x", uint64(42)) {
			t.Fatalf("unexpected value: %#v", val0)
		}
	})

	t.Run("i64 add full 64-bit precision", func(t *testing.T) {
		msg := baseWasmMessage(wasmAddI64)
		msg["exportName"] = "add64"
		a := uint64(1) << 50
		b := uint64(123456789)
		msg["functionArgs"] = []wasmValueWire{
			{Type: "i64", Bits: fmt.Sprintf("%016x", a)},
			{Type: "i64", Bits: fmt.Sprintf("%016x", b)},
		}
		frames := runServeWasmTest(t, msg, 0)
		res := frames[1]
		if res["success"] != true {
			t.Fatalf("unexpected failure: %#v", res)
		}
		val0 := res["values"].([]any)[0].(map[string]any)
		if val0["type"] != "i64" || val0["bits"] != fmt.Sprintf("%016x", a+b) {
			t.Fatalf("unexpected i64 result: %#v", val0)
		}
	})
}

func TestWasmWasiStdoutAndExitCode(t *testing.T) {
	msg := baseWasmMessage(wasmWasiHelloExit7)
	frames := runServeWasmTest(t, msg, 0)
	res := frames[1]
	if res["success"] != true {
		t.Fatalf("expected success with exitCode 7, got %#v", res)
	}
	if res["exitCode"] != float64(7) {
		t.Fatalf("expected exitCode 7, got %v", res["exitCode"])
	}
	stdout, err := base64.StdEncoding.DecodeString(res["stdoutBase64"].(string))
	if err != nil || string(stdout) != "hello wasm\n" {
		t.Fatalf("unexpected stdout: %q (%v)", string(stdout), err)
	}
}

func TestWasmStdoutTruncation(t *testing.T) {
	msg := baseWasmMessage(wasmWasiHelloExit7)
	msg["options"].(fields)["maxStdoutBytes"] = 5
	frames := runServeWasmTest(t, msg, 0)
	res := frames[1]
	if res["success"] != true || res["stdoutTruncated"] != true {
		t.Fatalf("expected truncated stdout, got %#v", res)
	}
	stdout, _ := base64.StdEncoding.DecodeString(res["stdoutBase64"].(string))
	if string(stdout) != "hello" {
		t.Fatalf("expected 'hello', got %q", string(stdout))
	}
}

func TestWasmInfiniteLoopTimeoutAndCancel(t *testing.T) {
	t.Run("timeout", func(t *testing.T) {
		msg := baseWasmMessage(wasmInfiniteLoop)
		msg["exportName"] = "spin"
		msg["options"].(fields)["timeoutMs"] = 50
		frames := runServeWasmTest(t, msg, 0)
		res := frames[1]
		if res["success"] != false {
			t.Fatalf("expected timeout failure, got %#v", res)
		}
		errObj := res["error"].(map[string]any)
		if errObj["code"] != "RUN_TIMEOUT" {
			t.Fatalf("expected RUN_TIMEOUT, got %#v", errObj)
		}
	})

	t.Run("cancel", func(t *testing.T) {
		msg := baseWasmMessage(wasmInfiniteLoop)
		msg["exportName"] = "spin"
		msg["options"].(fields)["timeoutMs"] = 10000
		frames := runServeWasmTest(t, msg, 40*time.Millisecond)
		res := frames[1]
		if res["success"] != false {
			t.Fatalf("expected abort failure, got %#v", res)
		}
		errObj := res["error"].(map[string]any)
		if errObj["code"] != "RUN_ABORTED" {
			t.Fatalf("expected RUN_ABORTED, got %#v", errObj)
		}
	})
}

func TestWasmMemoryLimitAndTrapAndCompileError(t *testing.T) {
	t.Run("memory limit exceeded", func(t *testing.T) {
		msg := baseWasmMessage(wasmLargeMemory)
		msg["options"].(fields)["memoryLimitBytes"] = 4 << 20 // 4 MiB < 32 MiB declared
		frames := runServeWasmTest(t, msg, 0)
		res := frames[1]
		if res["success"] != false {
			t.Fatalf("expected memory limit error, got %#v", res)
		}
		errObj := res["error"].(map[string]any)
		if errObj["code"] != "RUN_WASM_COMPILE_ERROR" {
			t.Fatalf("expected RUN_WASM_COMPILE_ERROR, got %#v", errObj)
		}
	})

	t.Run("trap unreachable", func(t *testing.T) {
		msg := baseWasmMessage(wasmTrapUnreachable)
		msg["exportName"] = "trap"
		frames := runServeWasmTest(t, msg, 0)
		errObj := frames[1]["error"].(map[string]any)
		if errObj["code"] != "RUN_WASM_TRAP" {
			t.Fatalf("expected RUN_WASM_TRAP, got %#v", errObj)
		}
	})

	t.Run("invalid wasm binary", func(t *testing.T) {
		msg := baseWasmMessage([]byte("not a wasm binary"))
		frames := runServeWasmTest(t, msg, 0)
		errObj := frames[1]["error"].(map[string]any)
		if errObj["code"] != "RUN_WASM_COMPILE_ERROR" {
			t.Fatalf("expected RUN_WASM_COMPILE_ERROR, got %#v", errObj)
		}
	})
}

func TestMemFSPathValidation(t *testing.T) {
	for _, bad := range []string{"", "/", "../secret", "a/../b", "a/./b", "a\\b", "foo\x00bar", "dir/"} {
		if _, ok := normalizeVirtualPath(bad); ok {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
	for _, good := range []string{"hello.txt", "/hello.txt", "/a/b/c.json"} {
		if _, ok := normalizeVirtualPath(good); !ok {
			t.Fatalf("expected %q to be accepted", good)
		}
	}
}

func TestWasmTableBudgetEnforcement(t *testing.T) {
	// (module (table 100000000 funcref) (func (export "_start")))
	// 100000000 in ULEB128 = 0x80 0xc2 0xd7 0x2f
	hugeTableMin := []byte{
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
		0x03, 0x02, 0x01, 0x00,
		0x04, 0x07, 0x01, 0x70, 0x00, 0x80, 0xc2, 0xd7, 0x2f,
		0x07, 0x0a, 0x01, 0x06, '_', 's', 't', 'a', 'r', 't', 0x00, 0x00,
		0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
	}
	frames := runServeWasmTest(t, baseWasmMessage(hugeTableMin), 0)
	if frames[1]["success"] != false {
		t.Fatalf("expected huge table min to be rejected, got %#v", frames[1])
	}
	errObj := frames[1]["error"].(map[string]any)
	if errObj["code"] != "RUN_WASM_COMPILE_ERROR" {
		t.Fatalf("expected RUN_WASM_COMPILE_ERROR, got %#v", errObj)
	}

	// (module (table 1 100000000 funcref) (func (export "_start")))
	hugeTableMax := []byte{
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
		0x03, 0x02, 0x01, 0x00,
		0x04, 0x08, 0x01, 0x70, 0x01, 0x01, 0x80, 0xc2, 0xd7, 0x2f,
		0x07, 0x0a, 0x01, 0x06, '_', 's', 't', 'a', 'r', 't', 0x00, 0x00,
		0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,
	}
	frames = runServeWasmTest(t, baseWasmMessage(hugeTableMax), 0)
	if frames[1]["success"] != false {
		t.Fatalf("expected huge table max to be rejected, got %#v", frames[1])
	}

	// (module (table 0 funcref) (func (export "_start") (drop (table.grow 0 (ref.null func) (i32.const 100)))))
	// Unbounded table disables reference-types so table.grow is rejected at compile time.
	unboundedTableGrow := []byte{
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
		0x03, 0x02, 0x01, 0x00,
		0x04, 0x04, 0x01, 0x70, 0x00, 0x00,
		0x07, 0x0a, 0x01, 0x06, '_', 's', 't', 'a', 'r', 't', 0x00, 0x00,
		0x0a, 0x0c, 0x01, 0x0a, 0x00, 0xd0, 0x70, 0x41, 0xe4, 0x00, 0xfc, 0x0f, 0x00, 0x1a, 0x0b,
	}
	frames = runServeWasmTest(t, baseWasmMessage(unboundedTableGrow), 0)
	if frames[1]["success"] != false {
		t.Fatalf("expected unbounded table.grow to be rejected, got %#v", frames[1])
	}
	errObj = frames[1]["error"].(map[string]any)
	if errObj["code"] != "RUN_WASM_COMPILE_ERROR" {
		t.Fatalf("expected RUN_WASM_COMPILE_ERROR for unbounded table.grow, got %#v", errObj)
	}
}
