// Linux-only, one-shot startup experiment. Not a replacement for the run API.
package main

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

//go:embed quickjs.wasm
var quickJS []byte

const maxSource = 256 * 1024

func run() (float64, error) {
	source, err := io.ReadAll(io.LimitReader(os.Stdin, maxSource+1))
	if err != nil || len(source) > maxSource {
		return 0, errors.New("invalid or oversized source")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	// Interpret rather than generating native code on every cold start.
	config := wazero.NewRuntimeConfigInterpreter().
		WithMemoryLimitPages(512).WithCloseOnContextDone(true)
	r := wazero.NewRuntimeWithConfig(ctx, config)
	defer r.Close(context.Background())
	if _, err := wasi_snapshot_preview1.Instantiate(ctx, r); err != nil {
		return 0, err
	}
	// Provide the reactor's required imports without wiring host callbacks or
	// module loading. Leave the timezone fixed at UTC.
	if _, err := r.NewHostModuleBuilder("env").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_get_timezone_offset").
		NewFunctionBuilder().WithFunc(func() uint32 { return 0 }).Export("host_interrupt").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32) {}).Export("host_promise_rejection").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_module_normalize").
		NewFunctionBuilder().WithFunc(func(uint32, uint32) uint32 { return 0 }).Export("host_module_load").
		NewFunctionBuilder().WithFunc(func(uint32, uint32, uint32, uint32, uint32) uint32 {
		panic("host callbacks disabled")
	}).Export("host_call").Instantiate(ctx); err != nil {
		return 0, err
	}
	compiled, err := r.CompileModule(ctx, quickJS)
	if err != nil {
		return 0, err
	}
	// No inherited argv, environment, descriptors, or filesystem preopens.
	m, err := r.InstantiateModule(ctx, compiled, wazero.NewModuleConfig().WithStartFunctions("_initialize"))
	if err != nil {
		return 0, err
	}
	call := func(name string, args ...uint64) ([]uint64, error) {
		f := m.ExportedFunction(name)
		if f == nil {
			return nil, fmt.Errorf("missing reactor export: %s", name)
		}
		return f.Call(ctx, args...)
	}
	res, err := call("qjs_init")
	if err != nil || res[0] != 0 {
		return 0, errors.New("QuickJS init failed")
	}
	if _, err := call("qjs_set_memory_limit", 16<<20); err != nil {
		return 0, err
	}
	if _, err := call("qjs_set_max_stack_size", 512<<10); err != nil {
		return 0, err
	}
	put := func(b []byte) (uint64, error) {
		ptr, err := call("wasm_malloc", uint64(len(b)+1))
		if err != nil || ptr[0] == 0 || !m.Memory().Write(api.DecodeU32(ptr[0]), append(b, 0)) {
			return 0, errors.New("could not write to guest memory")
		}
		return ptr[0], nil
	}
	code, err := put(source)
	if err != nil {
		return 0, err
	}
	filename, err := put([]byte("<input>"))
	if err != nil {
		return 0, err
	}
	value, err := call("qjs_eval", code, uint64(len(source)), filename, 0)
	if err != nil || value[0] == 0 {
		return 0, errors.New("evaluation failed")
	}
	isNumber, err := call("qjs_is_number", value[0])
	if err != nil || isNumber[0] != 1 {
		return 0, errors.New("expected a numeric evaluation result")
	}
	number, err := call("qjs_get_float64", value[0])
	if err != nil {
		return 0, err
	}
	result := math.Float64frombits(number[0])
	if math.IsNaN(result) || math.IsInf(result, 0) {
		return 0, errors.New("expected a finite result")
	}
	return result, nil
}

func main() {
	result, err := run()
	if err != nil {
		// Do not forward guest diagnostics or wasm traps to the caller.
		fmt.Fprintln(os.Stderr, "standalone evaluation rejected")
		os.Exit(1)
	}
	fmt.Println(result)
}
