package main

import (
	"bytes"
	"context"
	_ "embed"
	"fmt"
	"math"
	"os"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

//go:embed quickjs-snapshot.wasm
var quickJS []byte

const defaultMemoryLimitBytes = 64 << 20

// QuickJS-WASI handles and wasm_malloc addresses are wasm32 pointers. The
// one-shot module owns all long-lived handles. Free per-call temporaries so
// that loops over host functions do not exhaust the configured memory limit.
type vm struct {
	module                                                                             api.Module
	context                                                                            context.Context
	global, undefined, reset, register, trusted, serialize, formatter, errorSerializer uint64
}

// prewarmed holds a pristine, never-used Wasm instance and compilation cache
// prepared before the single run frame arrives on stdin.
type prewarmed struct {
	cache    wazero.CompilationCache
	runtime  wazero.Runtime
	module   api.Module
	memLimit int
	active   **worker
}

func (p *prewarmed) close() {
	if p == nil {
		return
	}
	if p.runtime != nil {
		_ = p.runtime.Close(context.Background())
		p.runtime = nil
	}
	if p.cache != nil {
		_ = p.cache.Close(context.Background())
		p.cache = nil
	}
}

func memoryLimitPages(memoryLimitBytes int) uint32 {
	// Leave space for the reactor, its stack, and temporary UTF-8 buffers.
	return uint32((memoryLimitBytes + maxFrame + (8 << 20) + 65535) >> 16)
}

func instantiatePrewarmed(ctx context.Context, cache wazero.CompilationCache) (*prewarmed, error) {
	var active *worker
	cfg := wazero.NewRuntimeConfig().
		WithMemoryLimitPages(memoryLimitPages(defaultMemoryLimitBytes)).
		WithCloseOnContextDone(true).
		WithDebugInfoEnabled(false)
	if cache != nil {
		cfg = cfg.WithCompilationCache(cache)
	}
	r := wazero.NewRuntimeWithConfig(ctx, cfg)
	ok := false
	defer func() {
		if !ok {
			_ = r.Close(ctx)
		}
	}()
	if _, err := wasi_snapshot_preview1.Instantiate(ctx, r); err != nil {
		return nil, err
	}
	if _, err := r.NewHostModuleBuilder("env").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_get_timezone_offset").
		NewFunctionBuilder().WithFunc(func() uint32 {
		if active == nil {
			panic(protocol())
		}
		active.check()
		return 0
	}).Export("host_interrupt").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32) {}).Export("host_promise_rejection").
		NewFunctionBuilder().WithFunc(func(base, name uint32) uint32 {
		if active == nil {
			panic(protocol())
		}
		return active.normalize(base, name)
	}).Export("host_module_normalize").
		NewFunctionBuilder().WithFunc(func(name, outLen uint32) uint32 {
		if active == nil {
			panic(protocol())
		}
		return active.load(name, outLen)
	}).Export("host_module_load").
		NewFunctionBuilder().WithFunc(func(p, n, thisArg, argc, argv uint32) uint32 {
		if active == nil {
			panic(protocol())
		}
		return active.hostCall(p, n, thisArg, argc, argv)
	}).Export("host_call").
		Instantiate(ctx); err != nil {
		return nil, err
	}
	compiled, err := r.CompileModule(ctx, quickJS)
	if err != nil {
		return nil, err
	}
	mod, err := r.InstantiateModule(ctx, compiled, wazero.NewModuleConfig().WithStartFunctions())
	if err != nil {
		return nil, err
	}
	ok = true
	return &prewarmed{
		cache:    cache,
		runtime:  r,
		module:   mod,
		memLimit: defaultMemoryLimitBytes,
		active:   &active,
	}, nil
}

func prewarmRuntime(cacheDir string) (*prewarmed, error) {
	ctx := context.Background()
	cache, err := wazero.NewCompilationCacheWithDir(cacheDir)
	if err == nil {
		p, compileErr := instantiatePrewarmed(ctx, cache)
		if compileErr == nil {
			return p, nil
		}
		_ = cache.Close(ctx)
	}
	// If the read-only AOT cache missed or was incompatible (for example after
	// a CPU feature change or corrupted entry, causing wazero fileCache.Add to
	// fail with EROFS), emit a diagnostic marker so the parent can evict and
	// rebuild the cache while falling back to an in-memory compilation cache.
	fmt.Fprintln(os.Stderr, "run-aot-cache-miss")
	memCache := wazero.NewCompilationCache()
	p, err := instantiatePrewarmed(ctx, memCache)
	if err != nil {
		_ = memCache.Close(ctx)
		return nil, err
	}
	return p, nil
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func (w *worker) configureVM() {
	w.context = w.ctx
	w.call("qjs_set_memory_limit", uint64(w.Options.MemoryLimitBytes))
	w.call("qjs_set_max_stack_size", uint64(min(512<<10, w.Options.MaxStackSizeBytes)))
	w.call("qjs_set_interrupt_handler", 1)
	if w.ModuleLoader {
		w.call("qjs_set_module_loader", 1)
	}
	w.global = w.handle("qjs_get_global")
	w.undefined = w.handle("qjs_get_undefined")
}

func (w *worker) init(r wazero.Runtime) {
	self := w
	w.activeRef = &self
	ctx := w.ctx
	_, err := wasi_snapshot_preview1.Instantiate(ctx, r)
	must(err)
	_, err = r.NewHostModuleBuilder("env").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_get_timezone_offset").
		NewFunctionBuilder().WithFunc(func() uint32 { w.check(); return 0 }).Export("host_interrupt").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32) {}).Export("host_promise_rejection").
		NewFunctionBuilder().WithFunc(w.normalize).Export("host_module_normalize").
		NewFunctionBuilder().WithFunc(w.load).Export("host_module_load").
		NewFunctionBuilder().WithFunc(w.hostCall).Export("host_call").Instantiate(ctx)
	must(err)
	compiled, err := r.CompileModule(ctx, quickJS)
	must(err)
	// No inherited environment, descriptors, arguments or filesystem access.
	// The embedded module is pre-initialized via snapshot: skip _initialize and qjs_init.
	w.module, err = r.InstantiateModule(ctx, compiled, wazero.NewModuleConfig().WithStartFunctions())
	must(err)
	w.configureVM()
}

// Traps unwind to run(), never to a host-visible stack trace. Re-entering the
// guest during host_call requires a new exported function instance per call.
func (v *vm) call(name string, args ...uint64) uint64 {
	res, err := v.module.ExportedFunction(name).Call(v.context, args...)
	must(err)
	if len(res) == 0 {
		return 0
	}
	return res[0]
}

func (v *vm) handle(name string, args ...uint64) uint64 {
	p := v.call(name, args...)
	if p == 0 {
		panic("QuickJS allocation failed")
	}
	return p
}

func (v *vm) drop(p uint64) { v.call("qjs_free_value", p) }

func (v *vm) free(p uint64) { v.call("wasm_free", p) }

func (v *vm) put(s string) uint64 {
	p := v.handle("wasm_malloc", uint64(len(s)+1))
	if !v.module.Memory().WriteString(uint32(p), s) || !v.module.Memory().WriteByte(uint32(p)+uint32(len(s)), 0) {
		panic("out of bounds")
	}
	return p
}

func (v *vm) read(p, n uint32) []byte {
	b, ok := v.module.Memory().Read(p, n)
	if !ok {
		panic("out of bounds")
	}
	return b
}

func (v *vm) ptr(p uint32) uint64 {
	x, ok := v.module.Memory().ReadUint32Le(p)
	if !ok || x == 0 {
		panic("invalid pointer")
	}
	return uint64(x)
}

func (v *vm) cstring(p uint32) string {
	b := v.read(p, v.module.Memory().Size()-p)
	n := bytes.IndexByte(b, 0)
	if n < 0 {
		panic("unterminated string")
	}
	return string(b[:n])
}

// Check the guest UTF-8 byte length before copying into Go memory so oversized
// host-call arguments cannot trigger unbounded host allocations.
func (v *vm) textBounded(h uint64, maxBytes uint32) (string, bool) {
	size := v.handle("wasm_malloc", 4)
	defer v.free(size)
	p := v.handle("qjs_get_string_len", h, size)
	defer v.call("qjs_free_cstring", p)
	n, ok := v.module.Memory().ReadUint32Le(uint32(size))
	if !ok {
		panic("out of bounds")
	}
	if n > maxBytes {
		return "", false
	}
	return string(v.read(uint32(p), n)), true
}

func (v *vm) text(h uint64, maxBytes uint32) string {
	s, ok := v.textBounded(h, maxBytes)
	if !ok {
		panic("string exceeds limit")
	}
	return s
}

func (v *vm) str(s string) uint64 {
	p := v.put(s)
	defer v.free(p)
	return v.handle("qjs_new_string", p, uint64(len(s)))
}

func (v *vm) number(n int64) uint64 { return v.handle("qjs_new_number", math.Float64bits(float64(n))) }

func (v *vm) function(s string) uint64 {
	p := v.put(s)
	defer v.free(p)
	return v.handle("qjs_new_host_function", p, uint64(len(s)), 0)
}

func (v *vm) get(obj uint64, key string) uint64 {
	p := v.put(key)
	defer v.free(p)
	return v.handle("qjs_get_prop_string", obj, p)
}

// qjs_set_prop_string retains its own reference. Consume the input handle.
func (v *vm) set(obj uint64, key string, value uint64) {
	p := v.put(key)
	defer v.free(p)
	v.call("qjs_set_prop_string", obj, p, value)
	v.drop(value)
}

func (v *vm) newError(msg string) uint64 {
	h := v.handle("qjs_new_error")
	v.set(h, "message", v.str(msg))
	return h
}

func (v *vm) throw(msg string) uint32 {
	h := v.newError(msg)
	v.call("qjs_throw", h)
	v.drop(h)
	return 0
}

func (v *vm) eval(source, file string, flags uint64) uint64 {
	code := v.put(source)
	defer v.free(code)
	name := v.put(file)
	defer v.free(name)
	return v.handle("qjs_eval", code, uint64(len(source)), name, flags)
}

func (v *vm) invoke(fn uint64, args ...uint64) uint64 {
	var p uint64
	if len(args) > 0 {
		p = v.handle("wasm_malloc", uint64(len(args)*4))
		defer v.free(p)
		for i, h := range args {
			if !v.module.Memory().WriteUint32Le(uint32(p)+uint32(4*i), uint32(h)) {
				panic("out of bounds")
			}
		}
	}
	return v.handle("qjs_call", fn, v.undefined, uint64(len(args)), p)
}

func (v *vm) exception(h uint64) bool { return v.call("qjs_is_exception", h) != 0 }
