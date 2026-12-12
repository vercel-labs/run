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
	// Use the native compiler where supported; fall back to the interpreter.
	// Leave space for the reactor, its stack, and temporary UTF-8 buffers.
	pages := uint32((w.Options.MemoryLimitBytes + maxFrame + (8 << 20) + 65535) >> 16)
	config := wazero.NewRuntimeConfig().WithMemoryLimitPages(pages).WithCloseOnContextDone(true)
	r := wazero.NewRuntimeWithConfig(w.ctx, config)
	defer r.Close(context.Background())
	w.init(r)
	w.installConsole()
	det := w.handle("qjs_new_object")
	w.set(det, "dateNowMs", w.number(w.Determinism.DateNowMs))
	w.set(det, "randomSeed", w.str(w.Determinism.RandomSeed))
	setup := w.checked(w.eval(w.SetupSource, "run-setup.js", 0), false)
	async, sync := w.function(asyncName), w.function(syncName)
	handles := w.checked(w.invoke(setup, async, sync, det), false)
	w.reset = w.get(handles, "resetDateNow")
	w.register = w.get(handles, "registerTrustedError")
	w.trusted = w.get(handles, "getTrustedErrorCode")
	w.serialize = w.get(handles, "serializeJsonPayload")
	for _, h := range []uint64{setup, handles, async, sync, det} {
		w.drop(h)
	}
	w.send("started", nil)
	w.resume()
	defer func() {
		if w.timer != nil {
			w.timer.Stop()
		}
	}()
	var promise uint64
	if w.SourceType == "module" {
		promise = w.checked(w.eval(w.WrappedSource, "<entry>", 1), true)
	} else {
		w.drop(w.checked(w.eval(w.WrappedSource, "run.js", 0), true))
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
	serializer := w.eval(w.ErrorSource, "run-error.js", 0)
	if w.exception(serializer) {
		return
	}
	flag := w.handle("qjs_get_false")
	if w.call("qjs_is_error", h) != 0 {
		flag = w.handle("qjs_get_true")
	}
	serialized := w.invoke(serializer, h, flag)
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

const formatSource = `(value, maxChars) => {
 let rendered;
 try { rendered = typeof value === 'string' ? value : JSON.stringify(value); } catch {}
 return String(rendered === undefined ? value : rendered).slice(0, maxChars)
 .replace(/[\u0000-\u001f\u007f-\u009f]/gu, c => c === '\t' ? '\t' : '\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
}`

func (w *worker) installConsole() {
	w.formatter = w.checked(w.eval(formatSource, "run-console.js", 0), false)
	console := w.handle("qjs_new_object")
	for _, name := range []string{"log", "info", "debug", "error"} {
		w.set(console, name, w.function("console."+name))
	}
	w.set(w.global, "console", console)
}

func (w *worker) console(callback string, argc, argv uint32) {
	if w.consoleBudget == 0 {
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
	w.consoleBudget -= line.Len()
	stream := "stdout"
	if callback == "console.error" {
		stream = "stderr"
	}
	w.send("console", fields{"stream": stream, "line": line.String()})
}
