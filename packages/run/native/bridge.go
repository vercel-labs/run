package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

const (
	hostFunction    = 1
	moduleNormalize = 2
	moduleLoad      = 3
)
const asyncName = "__runInvokeHostFunction"
const syncName = "__runInvokeSyncHostFunction"

type deferred struct{ resolve, reject uint64 }

func (w *worker) admit() {
	w.check()
	if w.BridgeRequestAccounting == "admitted" {
		return
	}
	if n := w.Options.MaxBridgeRequests; w.attempts >= n {
		w.fatal = fail("RUN_BRIDGE_LIMIT", fmt.Sprintf("JavaScript runtime exceeded the %d bridge request limit.", n), fields{"maxBridgeRequests": n})
		panic(w.fatal)
	}
	w.attempts++
}

func (w *worker) invalid(label, name, payload string) string {
	if len(name) > 1024 {
		return label + " name exceeds 1024 bytes."
	}
	if n := w.Options.MaxHostFunctionInputBytes; len(payload) > n {
		return fmt.Sprintf("%s arguments exceed the %d byte size limit.", label, n)
	}
	return ""
}

func (w *worker) syncRequest(kind int, name, payload string) response {
	w.requests++
	w.sequence++
	w.mu.Lock()
	w.issuedSync = w.sequence
	w.mu.Unlock()
	w.send("sync-request", fields{"sequence": w.sequence, "requestIndex": w.requests, "kind": kind, "name": wireString(name), "payload": wireString(payload)})
	m := w.receive(true)
	w.responses++
	return m
}

func (w *worker) assertActive() {
	if w.activeRef == nil || *w.activeRef != w {
		w.fatal = protocol()
		panic(w.fatal)
	}
}

func (w *worker) normalize(base, name uint32) uint32 {
	w.assertActive()
	return w.moduleRequest(moduleNormalize, 0, w.cstring(name), w.cstring(base))
}

func (w *worker) load(name, outLen uint32) uint32 {
	w.assertActive()
	return w.moduleRequest(moduleLoad, outLen, w.cstring(name))
}

func (w *worker) moduleRequest(kind int, outLen uint32, args ...string) uint32 {
	w.admit()
	// Reject oversized names and importers before JSON escaping expands them.
	importer := ""
	if len(args) > 1 {
		importer = args[1]
	}
	if problem := w.invalid("Synchronous bridge request", args[0], importer); problem != "" {
		return w.throw(problem)
	}
	wireArgs := make([]any, len(args))
	for i, arg := range args {
		wireArgs[i] = wireString(arg)
	}
	payload := string(encode(wireArgs))
	if problem := w.invalid("Synchronous bridge request", args[0], payload); problem != "" {
		return w.throw(problem)
	}
	// A valid empty import specifier belongs in the payload, not the binding name.
	name := args[0]
	if name == "" {
		name = "moduleLoader.load"
		if kind == moduleNormalize {
			name = "moduleLoader.normalize"
		}
	}
	if !w.syncRequestFits(kind, name, payload) {
		return w.throw(fmt.Sprintf("Synchronous bridge request arguments exceed the %d byte frame limit.", maxFrame))
	}
	m := w.syncRequest(kind, name, payload)
	if !*m.Success {
		if code := m.Error.Code; code != "" && code != "RUN_HOST_BRIDGE_ERROR" {
			w.fatal = m.Error
			panic(w.fatal)
		}
		return w.throw(m.Error.Message)
	}
	var value *jsString
	if json.Unmarshal([]byte(*m.Payload), &value) != nil || value == nil {
		if kind == moduleLoad {
			return w.throw("Module loader load() must return source text.")
		}
		return w.throw("Module loader normalize() must return a string.")
	}
	if kind == moduleLoad && !w.module.Memory().WriteUint32Le(outLen, uint32(len(*value))) {
		panic("out of bounds")
	}
	return uint32(w.put(string(*value))) // The module loader frees this buffer.
}

func (w *worker) resetTime(ms *int64) {
	if ms == nil {
		return
	}
	h := w.number(*ms)
	defer w.drop(h)
	w.drop(w.checked(w.invoke(w.reset, h), false))
}

// The C trampoline owns the arguments. It takes ownership of the returned
// handle too, so return a fresh promise or a fresh undefined reference.
func (w *worker) hostCall(p, n, _, argc, argv uint32) uint32 {
	w.assertActive()
	callback := string(w.read(p, n))
	if strings.HasPrefix(callback, "console.") {
		w.console(callback, argc, argv)
		return uint32(w.handle("qjs_get_undefined"))
	}
	w.admit()
	if (callback != asyncName || argc != 2) && (callback != syncName || argc != 3) {
		return w.throw("Invalid host callback")
	}
	name, ok := w.textBounded(w.ptr(argv), 1024)
	if !ok {
		return w.throw("Host function name exceeds 1024 bytes.")
	}
	maxInput := w.Options.MaxHostFunctionInputBytes
	input, ok := w.textBounded(w.ptr(argv+4), uint32(maxInput))
	if !ok {
		return w.throw(fmt.Sprintf("Host function arguments exceed the %d byte size limit.", maxInput))
	}
	if problem := w.invalid("Host function", name, input); problem != "" {
		return w.throw(problem)
	}
	if callback == syncName {
		if !w.syncRequestFits(hostFunction, name, input) {
			return w.throw(fmt.Sprintf("Host function arguments exceed the %d byte frame limit.", maxFrame))
		}
		m := w.syncRequest(hostFunction, name, input)
		w.resetTime(m.DateNowMs)
		var value string
		if *m.Success {
			value = "\x01" + string(*m.Payload)
		} else {
			value = "\x00" + string(encode(m.Error))
		}
		w.set(w.ptr(argv+8), "value", w.str(value))
		return uint32(w.handle("qjs_get_undefined"))
	}
	if !w.hostRequestFits(name, input) {
		return w.throw(fmt.Sprintf("Host function arguments exceed the %d byte frame limit.", maxFrame))
	}
	out := w.handle("wasm_malloc", 8)
	defer w.free(out)
	promise := w.handle("qjs_new_promise", out, out+4)
	if w.exception(promise) {
		w.drop(promise)
		return 0
	}
	w.requests++
	bridgeNum := w.requests - w.sequence
	id := fmt.Sprintf("%s:bridge-%d", w.InvocationID, bridgeNum)
	if _, exists := w.pending[id]; exists {
		w.fatal = protocol()
		panic(w.fatal)
	}
	w.pending[id] = deferred{w.ptr(uint32(out)), w.ptr(uint32(out + 4))}
	w.mu.Lock()
	w.issuedBridge = bridgeNum
	w.mu.Unlock()
	w.send("host-function-request", fields{"hostFunctionName": wireString(name), "inputJson": wireString(input), "requestId": id, "requestIndex": w.requests})
	return uint32(promise)
}

func (w *worker) settle(m response) {
	d, ok := w.pending[m.RequestID]
	if !ok {
		w.fatal = protocol()
		panic(w.fatal)
	}
	delete(w.pending, m.RequestID)
	defer w.drop(d.resolve)
	defer w.drop(d.reject)
	w.resetTime(m.DateNowMs)
	if *m.Success {
		value := w.str(string(*m.ValueJSON))
		defer w.drop(value)
		w.drop(w.checked(w.invoke(d.resolve, value), false))
	} else {
		value := w.newError(m.Error.Message)
		defer w.drop(value)
		name := w.str(m.Error.Name)
		defer w.drop(name)
		code := w.undefined
		if m.Error.Code != "" {
			code = w.str(m.Error.Code)
			defer w.drop(code)
		}
		w.drop(w.checked(w.invoke(w.register, value, name, code), false))
		w.drop(w.checked(w.invoke(d.reject, value), false))
	}
	w.responses++
}
