package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"

	"github.com/tetratelabs/wazero"
)

func encodeNamespaces(ns []string) string {
	if len(ns) == 0 {
		return "[]"
	}
	return string(encode(ns))
}

func (w *worker) run() (value string, problem *failure) {
	// Abort on the first limit violation, guest exception or Wasm trap. Never
	// settle discarded promises: their handlers could run during suspension.
	defer func() {
		caught := recover()
		if err := w.limit(); err != nil {
			problem = err
			return
		}
		if caught != nil {
			if err, ok := caught.(*failure); ok {
				problem = err
			} else {
				problem = fail("RUN_ERROR", "QuickJS execution failed.", nil)
			}
		}
	}()

	if w.warmed != nil && w.Options.MemoryLimitBytes == w.warmed.memLimit {
		if !w.fastExit {
			defer w.warmed.close()
		}
		if w.warmed.active == nil || *w.warmed.active != nil {
			w.fatal = protocol()
			panic(w.fatal)
		}
		*w.warmed.active = w
		w.activeRef = w.warmed.active
		w.module = w.warmed.module
		w.configureVM()
	} else {
		var config wazero.RuntimeConfig
		if w.interpret {
			config = wazero.NewRuntimeConfigInterpreter()
		} else {
			config = wazero.NewRuntimeConfig()
		}
		config = config.
			WithMemoryLimitPages(memoryLimitPages(w.Options.MemoryLimitBytes)).
			WithCloseOnContextDone(true).
			WithDebugInfoEnabled(false)
		if w.warmed != nil {
			// Reuse the already-loaded in-memory compilation cache; close only
			// the default-sized runtime instance.
			_ = w.warmed.runtime.Close(context.Background())
			w.warmed.runtime = nil
			config = config.WithCompilationCache(w.warmed.cache)
			if !w.fastExit {
				defer w.warmed.close()
			}
		} else if w.cacheDir != "" && !w.interpret {
			if cache, err := wazero.NewCompilationCacheWithDir(w.cacheDir); err == nil {
				if !w.fastExit {
					defer cache.Close(context.Background())
				}
				config = config.WithCompilationCache(cache)
			}
		}
		r := wazero.NewRuntimeWithConfig(w.ctx, config)
		if !w.fastExit {
			defer r.Close(context.Background())
		}
		w.init(r)
	}

	det := w.handle("qjs_new_object")
	w.set(det, "dateNowMs", w.number(w.Determinism.DateNowMs))
	w.set(det, "randomSeed", w.str(w.Determinism.RandomSeed))
	async, sync := w.function(asyncName), w.function(syncName)
	hostNs := w.str(encodeNamespaces(w.HostFunctionNamespaces))
	syncNs := w.str(encodeNamespaces(w.SyncHostFunctionNamespaces))
	configure := w.checked(w.get(w.global, "__runSnapshotConfigure"), false)
	handles := w.checked(w.invoke(configure, async, sync, det, hostNs, syncNs), false)
	w.reset = w.get(handles, "resetDateNow")
	w.register = w.get(handles, "registerTrustedError")
	w.trusted = w.get(handles, "getTrustedErrorCode")
	w.serialize = w.get(handles, "serializeJsonPayload")
	w.formatter = w.get(handles, "formatConsole")
	w.errorSerializer = w.get(handles, "serializeError")
	for _, h := range []uint64{configure, handles, async, sync, det, hostNs, syncNs} {
		w.drop(h)
	}

	// Install Linux seccomp-bpf allowlist (with W^X) and rlimits after AOT code
	// is mapped and before executing any untrusted guest source.
	if w.sandboxed {
		if err := hardenProcess(); err != nil {
			panic(fail("RUN_ERROR", "Sandbox hardening failed.", nil))
		}
	}

	w.send("started", nil)
	w.resume()
	// Stop CPU accounting before deferred runtime teardown on both normal
	// return and panic unwind so r.Close() is never charged to guest CPU time.
	defer w.stopGuestAccounting(false)
	var promise uint64
	if w.SourceType == "module" {
		promise = w.checked(w.eval(string(w.WrappedSource), "<entry>", 1), true)
	} else {
		w.drop(w.checked(w.eval(string(w.WrappedSource), "run.js", 0), true))
		promise = w.checked(w.get(w.global, "__runResult"), true)
	}
	result := w.await(promise)
	if w.SourceType == "module" {
		result = w.undefined
	}
	encoded := w.checked(w.invoke(w.serialize, result), false)
	value = w.text(encoded, math.MaxUint32)
	if n := w.Options.MaxResultBytes; len(value) > n {
		panic(fail("RUN_SERIALIZATION_ERROR", fmt.Sprintf("JavaScript runtime result exceeds the %d byte size limit.", n), fields{"bytes": len(value), "maxBytes": n}))
	}
	w.stopGuestAccounting(true)
	return value, nil
}

func (w *worker) await(promise uint64) uint64 {
	for {
		for w.call("qjs_is_job_pending") != 0 {
			w.check()
			if int32(w.call("qjs_execute_pending_job")) < 0 {
				panic(w.dump(w.handle("qjs_get_exception"), true))
			}
		}
		w.check()
		if w.call("qjs_is_promise", promise) == 0 {
			return promise
		}
		switch w.call("qjs_promise_state", promise) {
		case 1:
			return w.handle("qjs_promise_result", promise)
		case 2:
			panic(w.dump(w.handle("qjs_promise_result", promise), true))
		}
		// Only report idle after all jobs for the previous response have run.
		// An already settled result takes precedence over interruption.
		if w.requests != 0 {
			w.send("bridge-idle", fields{"requestCount": w.requests, "responseCount": w.responses})
		}
		w.settle(w.receive(false))
	}
}

func (w *worker) checked(h uint64, user bool) uint64 {
	if w.exception(h) {
		panic(w.dump(w.handle("qjs_get_exception"), user))
	}
	return h
}

var embeddedURL = regexp.MustCompile(`data:text/javascript;base64,[^\s)]+`)
var fileURL = regexp.MustCompile(`file:///[^\s)]+`)

func (w *worker) dump(h uint64, user bool) (problem *failure) {
	problem = &failure{Name: "Error", Message: "Guest error could not be serialized within limits."}
	if user {
		problem.Code = "RUN_USER_SOURCE_ERROR"
	}
	defer func() { _ = recover() }()
	var trusted string
	if user && w.trusted != 0 {
		code := w.invoke(w.trusted, h)
		if w.call("qjs_is_string", code) != 0 {
			trusted = w.text(code, 256)
		}
	}
	if w.errorSerializer == 0 {
		return
	}
	flag := w.handle("qjs_get_false")
	if w.call("qjs_is_error", h) != 0 {
		flag = w.handle("qjs_get_true")
	}
	serialized := w.invoke(w.errorSerializer, h, flag)
	if w.call("qjs_is_string", serialized) == 0 {
		return
	}
	raw := w.text(serialized, 64<<10)
	var data fields
	if json.Unmarshal([]byte(raw), &data) != nil {
		return
	}
	name, _ := data["name"].(string)
	if name == "" {
		name = "Error"
	}
	message, ok := data["message"].(string)
	if !ok {
		message = "[object Object]"
	}
	stack, _ := data["stack"].(string)
	stack = embeddedURL.ReplaceAllString(stack, "<run-worker>")
	stack = fileURL.ReplaceAllString(stack, "<internal>")
	details := data["details"]
	if len(encode(details)) > 16<<10 {
		details = nil
	}
	code, _ := data["code"].(string)
	if user {
		code = "RUN_USER_SOURCE_ERROR"
		if trusted != "" {
			code = trusted
			details = nil
		}
	} else if code != "RUN_DETACHED_BRIDGE_REQUEST" && code != "RUN_SERIALIZATION_ERROR" {
		code = ""
	}
	return &failure{Name: name, Message: message, Code: code, Stack: stack, Details: details}
}

func (w *worker) console(callback string, argc, argv uint32) {
	if w.consoleBudget == 0 || w.formatter == 0 {
		return
	}
	chars := w.number(int64(max(1, w.consoleBudget/max(1, int(argc)))))
	defer w.drop(chars)
	var line strings.Builder
	for i := uint32(0); i < argc; i++ {
		if i != 0 {
			line.WriteByte(' ')
		}
		h := w.invoke(w.formatter, w.ptr(argv+4*i), chars)
		if w.exception(h) {
			w.drop(w.handle("qjs_get_exception"))
			line.WriteString("[Unprintable QuickJS value]")
		} else {
			line.WriteString(w.text(h, math.MaxUint32))
		}
		w.drop(h)
		if line.Len() >= w.consoleBudget {
			w.consoleBudget = 0
			return
		}
	}
	line.WriteByte('\n')
	outLine := line.String()
	w.consoleBudget -= len(outLine)
	stream := "stdout"
	if callback == "console.error" {
		stream = "stderr"
	}
	envelope := len(encode(fields{
		"frameSeq":     w.nextOutSeq(),
		"invocationId": w.InvocationID,
		"line":         "",
		"sentinel":     w.Sentinel,
		"stream":       stream,
		"type":         "console",
	}))
	if !stringFitsFrame(envelope, outLine) {
		w.consoleBudget = 0
		return
	}
	w.send("console", fields{"stream": stream, "line": wireString(outLine)})
}
