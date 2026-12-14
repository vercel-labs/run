package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"flag"
	"fmt"
	"math"
	"os"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
	"github.com/tetratelabs/wazero/sys"
)

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func main() {
	wasmPath := flag.String("wasm", "", "path to input quickjs.wasm")
	setupPath := flag.String("setup", "", "path to guest snapshot setup JS")
	outPath := flag.String("out", "", "path to output pre-initialized quickjs-snapshot.wasm")
	flag.Parse()
	if *wasmPath == "" || *setupPath == "" || *outPath == "" {
		fmt.Fprintln(os.Stderr, "usage: snapshot -wasm <in> -setup <js> -out <out>")
		os.Exit(2)
	}
	if err := buildSnapshot(*wasmPath, *setupPath, *outPath); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func buildSnapshot(wasmPath, setupPath, outPath string) error {
	origWasm, err := os.ReadFile(wasmPath)
	if err != nil {
		return fmt.Errorf("read wasm: %w", err)
	}
	setupJS, err := os.ReadFile(setupPath)
	if err != nil {
		return fmt.Errorf("read setup: %w", err)
	}

	ctx := context.Background()
	r := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfigInterpreter())
	defer r.Close(ctx)

	if _, err := wasi_snapshot_preview1.Instantiate(ctx, r); err != nil {
		return fmt.Errorf("instantiate wasi: %w", err)
	}
	if _, err := r.NewHostModuleBuilder("env").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_get_timezone_offset").
		NewFunctionBuilder().WithFunc(func() uint32 { return 0 }).Export("host_interrupt").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32) {}).Export("host_promise_rejection").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_module_normalize").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_module_load").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32, uint32, uint32) uint32 { return 0 }).Export("host_call").
		Instantiate(ctx); err != nil {
		return fmt.Errorf("instantiate env: %w", err)
	}

	compiled, err := r.CompileModule(ctx, origWasm)
	if err != nil {
		return fmt.Errorf("compile wasm: %w", err)
	}
	modCfg := wazero.NewModuleConfig().
		WithStartFunctions("_initialize").
		WithRandSource(zeroReader{}).
		WithWalltime(func() (int64, int32) { return 0, 0 }, sys.ClockResolution(1)).
		WithNanotime(func() int64 { return 0 }, sys.ClockResolution(1))
	mod, err := r.InstantiateModule(ctx, compiled, modCfg)
	if err != nil {
		return fmt.Errorf("instantiate wasm: %w", err)
	}

	call := func(name string, args ...uint64) uint64 {
		res, err := mod.ExportedFunction(name).Call(ctx, args...)
		if err != nil {
			panic(fmt.Errorf("%s: %w", name, err))
		}
		if len(res) == 0 {
			return 0
		}
		return res[0]
	}
	put := func(s string) uint64 {
		p := call("wasm_malloc", uint64(len(s)+1))
		if p == 0 {
			panic("wasm_malloc failed")
		}
		if !mod.Memory().WriteString(uint32(p), s) || !mod.Memory().WriteByte(uint32(p)+uint32(len(s)), 0) {
			panic("memory write out of bounds")
		}
		return p
	}
	free := func(p uint64) { call("wasm_free", p) }
	drop := func(h uint64) { call("qjs_free_value", h) }
	setProp := func(obj uint64, key string, val uint64) {
		p := put(key)
		defer free(p)
		call("qjs_set_prop_string", obj, p, val)
		drop(val)
	}
	newHostFn := func(name string) uint64 {
		p := put(name)
		defer free(p)
		h := call("qjs_new_host_function", p, uint64(len(name)), 0)
		if h == 0 {
			panic("qjs_new_host_function failed")
		}
		return h
	}

	if call("qjs_init") != 0 {
		return fmt.Errorf("qjs_init failed")
	}

	// Install console before setup so HARDENING_SOURCE locks globalThis.console.
	global := call("qjs_get_global")
	consoleObj := call("qjs_new_object")
	for _, name := range []string{"log", "info", "debug", "error"} {
		setProp(consoleObj, name, newHostFn("console."+name))
	}
	setProp(global, "console", consoleObj)

	codePtr := put(string(setupJS))
	namePtr := put("run-setup.js")
	res := call("qjs_eval", codePtr, uint64(len(setupJS)), namePtr, 0)
	free(namePtr)
	free(codePtr)
	if call("qjs_is_exception", res) != 0 {
		exc := call("qjs_get_exception")
		drop(res)
		return fmt.Errorf("setup evaluation threw exception: %s", readException(ctx, mod, exc))
	}
	drop(res)
	drop(global)

	// Reclaim temporary setup allocations so the snapshot heap is minimal.
	call("qjs_run_gc")
	call("qjs_run_gc")

	mem := mod.Memory()
	memSize := mem.Size()
	if memSize%65536 != 0 {
		return fmt.Errorf("unexpected memory size %d", memSize)
	}
	pages := memSize / 65536
	rawMem, ok := mem.Read(0, memSize)
	if !ok {
		return fmt.Errorf("failed to read wasm memory")
	}
	memCopy := append([]byte(nil), rawMem...)
	spGlobal := mod.ExportedGlobal("__stack_pointer")
	if spGlobal == nil {
		return fmt.Errorf("missing __stack_pointer export")
	}
	sp := uint32(spGlobal.Get())

	snap, err := rewriteWasm(origWasm, memCopy, pages, sp)
	if err != nil {
		return fmt.Errorf("rewrite wasm: %w", err)
	}

	if err := verifySnapshot(ctx, snap); err != nil {
		return fmt.Errorf("verify snapshot: %w", err)
	}

	return os.WriteFile(outPath, snap, 0o644)
}

func readException(ctx context.Context, mod api.Module, exc uint64) string {
	sizePtr, err := mod.ExportedFunction("wasm_malloc").Call(ctx, 4)
	if err != nil || len(sizePtr) == 0 || sizePtr[0] == 0 {
		return "<unknown exception>"
	}
	defer mod.ExportedFunction("wasm_free").Call(ctx, sizePtr[0])
	strPtr, err := mod.ExportedFunction("qjs_get_string_len").Call(ctx, exc, sizePtr[0])
	if err != nil || len(strPtr) == 0 || strPtr[0] == 0 {
		return "<unprintable exception>"
	}
	defer mod.ExportedFunction("qjs_free_cstring").Call(ctx, strPtr[0])
	n, ok := mod.Memory().ReadUint32Le(uint32(sizePtr[0]))
	if !ok {
		return "<unreadable exception>"
	}
	b, ok := mod.Memory().Read(uint32(strPtr[0]), n)
	if !ok {
		return "<unreadable exception>"
	}
	return string(b)
}

func verifySnapshot(ctx context.Context, snap []byte) error {
	r := wazero.NewRuntimeWithConfig(ctx, wazero.NewRuntimeConfigInterpreter())
	defer r.Close(ctx)
	if _, err := wasi_snapshot_preview1.Instantiate(ctx, r); err != nil {
		return err
	}
	if _, err := r.NewHostModuleBuilder("env").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_get_timezone_offset").
		NewFunctionBuilder().WithFunc(func() uint32 { return 0 }).Export("host_interrupt").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32) {}).Export("host_promise_rejection").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_module_normalize").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_module_load").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32, uint32, uint32) uint32 { return 0 }).Export("host_call").
		Instantiate(ctx); err != nil {
		return err
	}
	compiled, err := r.CompileModule(ctx, snap)
	if err != nil {
		return err
	}
	// Do NOT run _initialize or qjs_init: the snapshot is already initialized.
	mod, err := r.InstantiateModule(ctx, compiled, wazero.NewModuleConfig().WithStartFunctions())
	if err != nil {
		return err
	}
	call := func(name string, args ...uint64) (uint64, error) {
		res, err := mod.ExportedFunction(name).Call(ctx, args...)
		if err != nil {
			return 0, err
		}
		if len(res) == 0 {
			return 0, nil
		}
		return res[0], nil
	}
	put := func(s string) (uint64, error) {
		p, err := call("wasm_malloc", uint64(len(s)+1))
		if err != nil || p == 0 {
			return 0, fmt.Errorf("wasm_malloc failed")
		}
		mod.Memory().WriteString(uint32(p), s)
		mod.Memory().WriteByte(uint32(p)+uint32(len(s)), 0)
		return p, nil
	}
	newStr := func(s string) (uint64, error) {
		p, err := put(s)
		if err != nil {
			return 0, err
		}
		defer call("wasm_free", p)
		return call("qjs_new_string", p, uint64(len(s)))
	}
	global, err := call("qjs_get_global")
	if err != nil || global == 0 {
		return fmt.Errorf("qjs_get_global failed on snapshot")
	}
	undef, err := call("qjs_get_undefined")
	if err != nil || undef == 0 {
		return fmt.Errorf("qjs_get_undefined failed on snapshot")
	}
	cfgKey, err := put("__runSnapshotConfigure")
	if err != nil {
		return err
	}
	defer call("wasm_free", cfgKey)
	fn, err := call("qjs_get_prop_string", global, cfgKey)
	if err != nil || fn == 0 {
		return fmt.Errorf("missing __runSnapshotConfigure on snapshot")
	}
	isFn, err := call("qjs_is_function", fn)
	if err != nil || isFn == 0 {
		return fmt.Errorf("__runSnapshotConfigure is not a function")
	}
	// Verify __runSnapshotConfigure actually seeds determinism, deletes itself,
	// returns handles, and evaluates JS in the snapshotted realm.
	det, err := call("qjs_new_object")
	if err != nil || det == 0 {
		return fmt.Errorf("qjs_new_object failed on snapshot")
	}
	nowVal, err := call("qjs_new_number", math.Float64bits(1234))
	if err != nil {
		return err
	}
	nowKey, err := put("dateNowMs")
	if err != nil {
		return err
	}
	defer call("wasm_free", nowKey)
	_, _ = call("qjs_set_prop_string", det, nowKey, nowVal)
	seedVal, err := newStr("0123456789abcdef0123456789abcdef")
	if err != nil {
		return err
	}
	seedKey, err := put("randomSeed")
	if err != nil {
		return err
	}
	defer call("wasm_free", seedKey)
	_, _ = call("qjs_set_prop_string", det, seedKey, seedVal)
	emptyNs, err := newStr("[]")
	if err != nil {
		return err
	}
	argsPtr, err := call("wasm_malloc", 5*4)
	if err != nil || argsPtr == 0 {
		return fmt.Errorf("wasm_malloc args failed")
	}
	defer call("wasm_free", argsPtr)
	for i, h := range []uint64{undef, undef, det, emptyNs, emptyNs} {
		mod.Memory().WriteUint32Le(uint32(argsPtr)+uint32(4*i), uint32(h))
	}
	handles, err := call("qjs_call", fn, undef, 5, argsPtr)
	if err != nil || handles == 0 {
		return fmt.Errorf("__runSnapshotConfigure call failed: %v", err)
	}
	if exc, _ := call("qjs_is_exception", handles); exc != 0 {
		return fmt.Errorf("__runSnapshotConfigure threw exception")
	}
	// Verify one-shot bootstrap property was deleted and Date.now() returns 1234.
	smoke := `if ('__runSnapshotConfigure' in globalThis) throw new Error('leaked'); if (Date.now() !== 1234) throw new Error('bad date'); 42`
	smokePtr, err := put(smoke)
	if err != nil {
		return err
	}
	defer call("wasm_free", smokePtr)
	filePtr, err := put("verify.js")
	if err != nil {
		return err
	}
	defer call("wasm_free", filePtr)
	evalRes, err := call("qjs_eval", smokePtr, uint64(len(smoke)), filePtr, 0)
	if err != nil || evalRes == 0 {
		return fmt.Errorf("snapshot smoke eval failed")
	}
	if exc, _ := call("qjs_is_exception", evalRes); exc != 0 {
		return fmt.Errorf("snapshot smoke eval threw exception")
	}
	return nil
}

type dataSegment struct {
	offset uint32
	data   []byte
}

func buildDataSegments(mem []byte) []dataSegment {
	const maxZeroGap = 64
	var segs []dataSegment
	i := 0
	n := len(mem)
	for i < n {
		for i < n && mem[i] == 0 {
			i++
		}
		if i >= n {
			break
		}
		start := i
		end := i
		for i < n {
			if mem[i] != 0 {
				i++
				end = i
				continue
			}
			gapStart := i
			for i < n && mem[i] == 0 && i-gapStart < maxZeroGap {
				i++
			}
			if i >= n || mem[i] == 0 {
				break
			}
		}
		segs = append(segs, dataSegment{
			offset: uint32(start),
			data:   mem[start:end],
		})
	}
	return segs
}

func validateActiveDataSection(payload []byte) error {
	count, off, err := readU32(payload)
	if err != nil {
		return fmt.Errorf("data section count: %w", err)
	}
	for i := uint32(0); i < count; i++ {
		flags, n, err := readU32(payload[off:])
		if err != nil {
			return fmt.Errorf("data segment %d flags: %w", i, err)
		}
		off += n
		if flags != 0 {
			return fmt.Errorf("unsupported non-active data segment %d (flags=%d)", i, flags)
		}
		// Active segment offset expression must be i32.const <sleb128> end (0x41 ... 0x0b).
		if off >= len(payload) || payload[off] != 0x41 {
			return fmt.Errorf("unsupported data segment %d offset opcode", i)
		}
		off++
		for off < len(payload) && (payload[off]&0x80) != 0 {
			off++
		}
		if off >= len(payload) {
			return fmt.Errorf("truncated data segment %d offset sleb128", i)
		}
		off++ // final SLEB128 byte
		if off >= len(payload) || payload[off] != 0x0b {
			return fmt.Errorf("unterminated data segment %d offset expr", i)
		}
		off++ // skip 0x0b end
		segLen, n, err := readU32(payload[off:])
		if err != nil {
			return fmt.Errorf("data segment %d len: %w", i, err)
		}
		off += n
		if off+int(segLen) > len(payload) {
			return fmt.Errorf("truncated data segment %d", i)
		}
		off += int(segLen)
	}
	if off != len(payload) {
		return fmt.Errorf("data section trailing bytes: consumed %d of %d", off, len(payload))
	}
	return nil
}

func rewriteWasm(orig []byte, mem []byte, pages uint32, stackPointer uint32) ([]byte, error) {
	if len(orig) < 8 || !bytes.Equal(orig[:8], []byte{0x00, 'a', 's', 'm', 0x01, 0x00, 0x00, 0x00}) {
		return nil, fmt.Errorf("invalid wasm header")
	}
	segs := buildDataSegments(mem)

	var out bytes.Buffer
	out.Write(orig[:8])

	off := 8
	seenMem, seenGlobal, seenData := false, false, false
	for off < len(orig) {
		secID := orig[off]
		off++
		secLen, n, err := readU32(orig[off:])
		if err != nil {
			return nil, fmt.Errorf("section %d length: %w", secID, err)
		}
		off += n
		if off+int(secLen) > len(orig) {
			return nil, fmt.Errorf("truncated section %d", secID)
		}
		payload := orig[off : off+int(secLen)]
		off += int(secLen)

		switch secID {
		case 8: // start
			return nil, fmt.Errorf("unsupported wasm start section in snapshot input")

		case 5: // memory
			seenMem = true
			count, m, err := readU32(payload)
			if err != nil || count != 1 {
				return nil, fmt.Errorf("unsupported memory count in snapshot input")
			}
			flags, fn, err := readU32(payload[m:])
			if err != nil || flags != 0 {
				return nil, fmt.Errorf("unsupported memory limits flags=%d in snapshot input", flags)
			}
			_, mn, err := readU32(payload[m+fn:])
			if err != nil || m+fn+mn != len(payload) {
				return nil, fmt.Errorf("unexpected memory section layout")
			}
			var body bytes.Buffer
			writeU32(&body, 1)     // 1 memory
			body.WriteByte(0x00)   // flags: min only
			writeU32(&body, pages) // initial pages
			writeSection(&out, 5, body.Bytes())

		case 6: // global
			seenGlobal = true
			count, m, err := readU32(payload)
			if err != nil || count != 1 || m+2 > len(payload) || payload[m] != 0x7f || payload[m+1] != 0x01 {
				return nil, fmt.Errorf("unexpected global section shape")
			}
			var body bytes.Buffer
			writeU32(&body, 1)
			body.WriteByte(0x7f) // i32
			body.WriteByte(0x01) // mutable
			body.WriteByte(0x41) // i32.const
			writeS32(&body, int32(stackPointer))
			body.WriteByte(0x0b) // end
			writeSection(&out, 6, body.Bytes())

		case 12: // datacount
			var body bytes.Buffer
			writeU32(&body, uint32(len(segs)))
			writeSection(&out, 12, body.Bytes())

		case 11: // data
			seenData = true
			if err := validateActiveDataSection(payload); err != nil {
				return nil, err
			}
			var body bytes.Buffer
			writeU32(&body, uint32(len(segs)))
			for _, seg := range segs {
				body.WriteByte(0x00) // active, memory 0
				body.WriteByte(0x41) // i32.const
				writeS32(&body, int32(seg.offset))
				body.WriteByte(0x0b) // end
				writeU32(&body, uint32(len(seg.data)))
				body.Write(seg.data)
			}
			writeSection(&out, 11, body.Bytes())

		default:
			writeSection(&out, secID, payload)
		}
	}
	if !seenMem || !seenGlobal || !seenData {
		return nil, fmt.Errorf("missing expected wasm sections (mem=%v global=%v data=%v)", seenMem, seenGlobal, seenData)
	}
	return out.Bytes(), nil
}

func writeSection(out *bytes.Buffer, id byte, body []byte) {
	out.WriteByte(id)
	writeU32(out, uint32(len(body)))
	out.Write(body)
}

func readU32(b []byte) (uint32, int, error) {
	v, n := binary.Uvarint(b)
	if n <= 0 || v > 0xffffffff {
		return 0, 0, fmt.Errorf("invalid uleb128")
	}
	return uint32(v), n, nil
}

func writeU32(out *bytes.Buffer, v uint32) {
	var buf [binary.MaxVarintLen32]byte
	n := binary.PutUvarint(buf[:], uint64(v))
	out.Write(buf[:n])
}

func writeS32(out *bytes.Buffer, v int32) {
	for {
		b := byte(v & 0x7f)
		v >>= 7
		if (v == 0 && b&0x40 == 0) || (v == -1 && b&0x40 != 0) {
			out.WriteByte(b)
			return
		}
		out.WriteByte(b | 0x80)
	}
}
