package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"maps"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testSentinel = "0123456789abcdef0123456789abcdef"
const otherSentinel = "fedcba9876543210fedcba9876543210"

func request(code string) runMessage {
	var m runMessage
	m.Type = "run"
	m.InvocationID = "test"
	m.Sentinel = testSentinel
	m.FrameSeq = 1
	m.SourceType = "function-body"
	m.BridgeRequestAccounting = "attempts"
	m.HostFunctionNamespaces = []string{"tools"}
	m.SyncHostFunctionNamespaces = []string{"syncTools"}
	m.WrappedSource = jsString("globalThis.__runResult = (async()=>{" + code + "})()")
	o := &m.Options
	o.CPUTimeoutMs = 1000
	o.ExecutionTimeoutMs = 15000
	o.TimeoutMs = 15000
	o.MaxBridgeRequests = 4
	o.MaxHostFunctionInputBytes = 1024
	o.MaxConsoleOutputBytes = 32
	o.MaxResultBytes = 4096
	o.MemoryLimitBytes = 16 << 20
	o.MaxStackSizeBytes = 512 << 10
	return m
}

type session struct {
	t      *testing.T
	stdin  *io.PipeWriter
	stdout *io.PipeReader
	outSeq int
	inSeq  int
}

func startWithConfig(t *testing.T, m runMessage, cfg serveConfig) *session {
	t.Helper()
	r, in := io.Pipe()
	out, w := io.Pipe()
	s := &session{t: t, stdin: in, stdout: out, outSeq: 1, inSeq: 1}
	t.Cleanup(func() { in.Close(); out.Close() })
	go func() { w.CloseWithError(serve(r, w, cfg)) }()
	s.send(m)
	s.expect("started", nil)
	return s
}

func start(t *testing.T, m runMessage) *session {
	return startWithConfig(t, m, serveConfig{})
}

func (s *session) sendRaw(raw []byte) {
	s.t.Helper()
	if err := binary.Write(s.stdin, binary.BigEndian, uint32(len(raw))); err != nil {
		s.t.Fatal(err)
	}
	if _, err := s.stdin.Write(raw); err != nil {
		s.t.Fatal(err)
	}
}

func (s *session) send(m any) {
	s.t.Helper()
	if f, ok := m.(fields); ok {
		if _, has := f["invocationId"]; !has {
			f["invocationId"] = "test"
		}
		if _, has := f["sentinel"]; !has {
			f["sentinel"] = testSentinel
		}
		if _, has := f["frameSeq"]; !has {
			f["frameSeq"] = s.outSeq
		}
	}
	s.outSeq++
	s.sendRaw(encode(m))
}

func (s *session) expect(kind string, values fields) fields {
	s.t.Helper()
	var got fields
	if err := frame(s.stdout, &got); err != nil {
		s.t.Fatal(err)
	}
	if got["type"] != kind || got["invocationId"] != "test" || got["sentinel"] != testSentinel || got["frameSeq"] != float64(s.inSeq) {
		s.t.Fatalf("want %s (seq %d), got %v", kind, s.inSeq, got)
	}
	s.inSeq++
	for key, want := range values {
		if !bytes.Equal(encode(got[key]), encode(want)) {
			s.t.Fatalf("want %s=%v, got %v", key, want, got)
		}
	}
	if kind == "result" {
		s.expect("ready", nil)
	}
	return got
}

func (s *session) failure(code string) {
	s.t.Helper()
	m := s.expect("result", fields{"success": false})
	if m["error"].(map[string]any)["code"] != code {
		s.t.Fatalf("want %s, got %v", code, m)
	}
}

func TestInterleavedResponses(t *testing.T) {
	s := start(t, request(`const a=tools.a(),b=tools.b();const pa=Promise.resolve(a),pb=Promise.resolve(b);await Promise.resolve();await Promise.resolve();const c=syncTools.c();return [await pa,await pb,c,Date.now()]`))
	s.expect("host-function-request", fields{"requestIndex": 1, "requestId": "test:bridge-1", "hostFunctionName": "tools.a"})
	s.expect("host-function-request", fields{"requestIndex": 2, "requestId": "test:bridge-2", "hostFunctionName": "tools.b"})
	s.expect("sync-request", fields{"requestIndex": 3, "sequence": 1, "kind": 1, "name": "syncTools.c"})
	s.send(fields{"type": "bridge-response", "requestId": "test:bridge-2", "dateNowMs": 2, "success": true, "valueJson": `["B"]`})
	s.send(fields{"type": "sync-response", "sequence": 1, "success": true, "dateNowMs": 1, "payload": `["C"]`})
	s.expect("bridge-idle", fields{"requestCount": 3, "responseCount": 1})
	s.expect("bridge-idle", fields{"requestCount": 3, "responseCount": 2})
	s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "dateNowMs": 3, "success": true, "valueJson": `["A"]`})
	s.expect("result", fields{"success": true, "valueJson": `[[1,2,3,4],"A","B","C",3]`})
}

func TestModuleAndConsole(t *testing.T) {
	m := request("")
	m.SourceType = "module"
	m.ModuleLoader = true
	m.WrappedSource = `import {x} from 'test'; console.log(x);console.error('too long')`
	m.Options.MaxConsoleOutputBytes = 4
	s := start(t, m)
	s.expect("sync-request", fields{"sequence": 1, "kind": 2, "payload": `["test","<entry>"]`})
	s.send(fields{"type": "sync-response", "sequence": 1, "success": true, "payload": `"test.js"`})
	s.expect("sync-request", fields{"sequence": 2, "kind": 3, "name": "test.js"})
	s.send(fields{"type": "sync-response", "sequence": 2, "success": true, "payload": `"export const x='hi'"`})
	s.expect("console", fields{"stream": "stdout", "line": "hi\n"})
	s.expect("result", fields{"success": true})
}

func TestBudgets(t *testing.T) {
	m := request(`await tools.a();console.log('resumed');while(true){}`)
	m.Options.CPUTimeoutMs = 100
	s := start(t, m)
	s.expect("host-function-request", nil)
	s.expect("bridge-idle", nil)
	time.Sleep(150 * time.Millisecond)
	s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[0]", "dateNowMs": 0})
	s.expect("console", fields{"line": "resumed\n"})
	s.failure("RUN_CPU_TIMEOUT")

	m = request(`for(let i=0;i<2;i++)try{syncTools.a('xxxxx')}catch{};return 1`)
	m.Options.MaxBridgeRequests = 1
	m.Options.MaxHostFunctionInputBytes = 4
	start(t, m).failure("RUN_BRIDGE_LIMIT")

	m = request(`return 'é'`)
	m.Options.MaxResultBytes = 5
	start(t, m).failure("RUN_SERIALIZATION_ERROR")
}

func TestGuestAndTrustedErrors(t *testing.T) {
	start(t, request(`throw Object.assign(new Error('test'),{code:'RUN_TIMEOUT'})`)).failure("RUN_USER_SOURCE_ERROR")
	s := start(t, request(`return await tools.a()`))
	s.expect("host-function-request", nil)
	s.expect("bridge-idle", nil)
	s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": false, "error": fields{"name": "Error", "message": "bad", "code": "RUN_HOST_FUNCTION_ERROR"}, "dateNowMs": 2})
	s.failure("RUN_HOST_FUNCTION_ERROR")
}

func TestCancel(t *testing.T) {
	s := start(t, request(`try{await tools.a()}finally{console.error('not expected')}`))
	s.expect("host-function-request", nil)
	s.expect("bridge-idle", nil)
	s.send(fields{"type": "cancel"})
	s.failure("RUN_ABORTED")
}

func TestUnknownRequestIDIsProtocolError(t *testing.T) {
	s := start(t, request(`return await tools.a()`))
	s.expect("host-function-request", nil)
	s.expect("bridge-idle", nil)
	s.send(fields{"type": "bridge-response", "requestId": "test:bridge-999", "success": true, "valueJson": "[0]", "dateNowMs": 0})
	s.failure("RUN_PROTOCOL_ERROR")
}

func TestPrecompileAndCachedRun(t *testing.T) {
	cacheDir := t.TempDir()
	if err := precompile(cacheDir); err != nil {
		t.Fatalf("precompile failed: %v", err)
	}
	// 1. Default 64 MiB limit exercises the prewarmed fast path
	// including host callbacks and cancellation.
	mDefault := request(`const x = await tools.a(); return x + 2`)
	mDefault.Options.MemoryLimitBytes = defaultMemoryLimitBytes
	s := startWithConfig(t, mDefault, serveConfig{cacheDir: cacheDir})
	s.expect("host-function-request", fields{"hostFunctionName": "tools.a"})
	s.expect("bridge-idle", nil)
	s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[40]", "dateNowMs": 1})
	s.expect("result", fields{"success": true, "valueJson": `[42]`})

	mCancel := request(`await tools.a()`)
	mCancel.Options.MemoryLimitBytes = defaultMemoryLimitBytes
	sc := startWithConfig(t, mCancel, serveConfig{cacheDir: cacheDir})
	sc.expect("host-function-request", nil)
	sc.expect("bridge-idle", nil)
	sc.send(fields{"type": "cancel"})
	sc.failure("RUN_ABORTED")

	// 2. Non-default 16 MiB limit exercises re-instantiation from the in-memory
	// compilation cache.
	mCustom := request(`return 40 + 2`)
	mCustom.Options.MemoryLimitBytes = 16 << 20
	startWithConfig(t, mCustom, serveConfig{cacheDir: cacheDir}).expect("result", fields{"success": true, "valueJson": `[42]`})
}

func TestSlowStdoutWriteDoesNotTriggerCPUTimeout(t *testing.T) {
	m := request(`console.log('a'.repeat(50)); return 1`)
	m.Options.CPUTimeoutMs = 150
	m.Options.MaxConsoleOutputBytes = 1024
	r, in := io.Pipe()
	out, w := io.Pipe()
	s := &session{t: t, stdin: in, stdout: out, outSeq: 1, inSeq: 1}
	t.Cleanup(func() { in.Close(); out.Close() })
	go func() { w.CloseWithError(serve(r, w, serveConfig{})) }()
	s.send(m)
	s.expect("started", nil)
	// Delay reading stdout longer than CPUTimeoutMs so console write blocks on
	// the unbuffered pipe. Guest CPU accounting must pause during pipe backpressure.
	time.Sleep(250 * time.Millisecond)
	s.expect("console", nil)
	s.expect("result", fields{"success": true, "valueJson": `[1]`})
}

func TestMalformedFrames(t *testing.T) {
	for _, b := range [][]byte{{0, 0, 0, 0}, {4, 0, 0, 1}, {0, 0, 0, 1, 255}, {0, 0, 0, 2, '{'}} {
		if frame(bytes.NewReader(b), new(fields)) == nil {
			t.Fatalf("accepted %v", b)
		}
	}
	// Reject unknown fields and trailing tokens when decoding into a struct.
	encodeWire := func(raw string) []byte {
		var buf bytes.Buffer
		_ = binary.Write(&buf, binary.BigEndian, uint32(len(raw)))
		buf.WriteString(raw)
		return buf.Bytes()
	}
	var resp response
	if frame(bytes.NewReader(encodeWire(`{"type":"cancel","unknownField":1}`)), &resp) == nil {
		t.Fatal("accepted unknown field in response frame")
	}
	if frame(bytes.NewReader(encodeWire(`{"type":"cancel"}{}`)), &resp) == nil {
		t.Fatal("accepted trailing JSON object in response frame")
	}
	if frame(bytes.NewReader(encodeWire(`{"type":"cancel"} garbage`)), &resp) == nil {
		t.Fatal("accepted trailing garbage in response frame")
	}
}

func TestParentEOFWhileBusy(t *testing.T) {
	// EOF must be observable even behind an unconsumed response, without
	// waiting for the guest to yield or for the CPU timer to fire.
	m := request(`const p = tools.a(); p.then(() => {}); await Promise.resolve(); while(true){}`)
	m.Options.CPUTimeoutMs = 10000
	s := start(t, m)
	s.expect("host-function-request", nil)
	s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[0]", "dateNowMs": 0})
	before := time.Now()
	if err := s.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	s.failure("RUN_ABORTED")
	if time.Since(before) > 2*time.Second {
		t.Fatal("worker did not stop promptly on EOF")
	}
}

func TestParentEOFDuringSyncWait(t *testing.T) {
	s := start(t, request(`syncTools.a()`))
	s.expect("sync-request", nil)
	if err := s.stdin.Close(); err != nil {
		t.Fatal(err)
	}
	s.failure("RUN_ABORTED")
}

func TestQueuedResponseBudget(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	w := worker{
		runMessage:    request(""),
		ctx:           ctx,
		wake:          make(chan struct{}, 1),
		pending:       map[string]deferred{"test:bridge-1": {}, "test:bridge-2": {}, "test:bridge-3": {}},
		seenResponses: make(map[string]struct{}),
		issuedBridge:  3,
		issuedSync:    1,
		sequence:      1,
	}
	// Account at the exact limit without allocating a 64 MiB fixture.
	for _, id := range []string{"test:bridge-1", "test:bridge-2"} {
		if err := w.enqueue(response{Type: "bridge-response", RequestID: id, wireBytes: maxFrame / 2}); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.enqueue(response{Type: "sync-response", Sequence: 1}); err != nil {
		t.Fatal(err)
	}
	if _, ok := w.dequeue(true); !ok || w.queuedBytes != maxFrame {
		t.Fatal("sync reply changed the async byte budget")
	}
	var wire bytes.Buffer
	sender := worker{runMessage: request(""), out: &wire, outSeq: 2}
	sender.send("bridge-response", fields{"requestId": "test:bridge-3", "success": true, "valueJson": "[0]", "dateNowMs": 1})
	w.readResponses(&wire, cancel)
	if problem := w.limit(); problem == nil || problem.Code != "RUN_BRIDGE_LIMIT" {
		t.Fatalf("expected typed queue failure, got %v", problem)
	}
	if m, ok := w.dequeue(false); !ok || m.RequestID != "test:bridge-1" || w.queuedBytes != maxFrame/2 {
		t.Fatal("dequeue did not release the first response budget")
	}
}

func TestOversizedEncodedResult(t *testing.T) {
	var out bytes.Buffer
	w := worker{runMessage: request(""), out: &out, outSeq: 1}
	// U+2028 takes three bytes in a JSON string but six once escaped for the
	// outer Go JSON frame. The raw result alone fits the transport budget.
	value := `"` + strings.Repeat("\u2028", maxFrame/6+1) + `"`
	w.send("result", fields{"success": true, "valueJson": value})
	var got fields
	if err := frame(&out, &got); err != nil {
		t.Fatal(err)
	}
	if got["success"] != false || got["error"].(map[string]any)["code"] != "RUN_SERIALIZATION_ERROR" {
		t.Fatal("expected typed oversized result failure")
	}
	// Verify resultFits matches actual Go encoding/json frame length for \b, \f,
	// and low control characters (\x01).
	for _, sample := range []string{
		strings.Repeat("\b", maxFrame/2),
		strings.Repeat("\f", maxFrame/2),
		strings.Repeat("\x01", maxFrame/6+1),
	} {
		actualFits := len(encode(fields{
			"type":         "result",
			"invocationId": w.InvocationID,
			"sentinel":     w.Sentinel,
			"frameSeq":     w.nextOutSeq(),
			"success":      true,
			"valueJson":    sample,
		})) <= maxFrame
		if gotFits := w.resultFits(sample); gotFits != actualFits {
			t.Fatalf("resultFits=%v disagreed with actual encode<=maxFrame (%v)", gotFits, actualFits)
		}
	}
}

func TestDeadlineExceededBoundary(t *testing.T) {
	// Use a future deadline so now.After(deadline) is false and only the
	// explicit DeadlineExceeded cause check triggers RUN_TIMEOUT.
	base, stop := context.WithTimeout(context.Background(), time.Minute)
	defer stop()
	ctx, cancel := context.WithCancelCause(base)
	cancel(context.DeadlineExceeded)
	w := worker{runMessage: request(""), ctx: ctx}
	problem := w.limit()
	if problem == nil || problem.Code != "RUN_TIMEOUT" {
		t.Fatalf("expected RUN_TIMEOUT on DeadlineExceeded cause, got %v", problem)
	}
}

func TestModuleNameBeforePayloadLimit(t *testing.T) {
	m := request(`try {await import('\u0001'.repeat(70000))} catch(e) {return e.message}`)
	m.ModuleLoader = true
	m.Options.MaxHostFunctionInputBytes = 16
	s := start(t, m)
	s.expect("result", fields{"success": true, "valueJson": `["Synchronous bridge request name exceeds 1024 bytes."]`})
}

func TestServeEnforceOneShot(t *testing.T) {
	var guard atomic.Bool
	cfg := serveConfig{enforceOneShot: true, oneShotGuard: &guard}
	s := startWithConfig(t, request(`return 1`), cfg)
	s.expect("result", fields{"success": true, "valueJson": `[1]`})

	var out bytes.Buffer
	var in bytes.Buffer
	b := encode(request(`return 2`))
	_ = binary.Write(&in, binary.BigEndian, uint32(len(b)))
	in.Write(b)
	if err := serve(&in, &out, cfg); !errors.Is(err, errProtocol) {
		t.Fatalf("expected errProtocol on second one-shot serve(), got %v", err)
	}
}

func TestRunMessageSentinelAndFrameSeqValidation(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*runMessage)
	}{
		{"missing sentinel", func(m *runMessage) { m.Sentinel = "" }},
		{"short sentinel", func(m *runMessage) { m.Sentinel = "0123456789abcdef" }},
		{"uppercase sentinel", func(m *runMessage) { m.Sentinel = strings.ToUpper(testSentinel) }},
		{"non-hex sentinel", func(m *runMessage) { m.Sentinel = strings.Repeat("g", 32) }},
		{"frameSeq 0", func(m *runMessage) { m.FrameSeq = 0 }},
		{"frameSeq 2", func(m *runMessage) { m.FrameSeq = 2 }},
		{"negative dateNowMs", func(m *runMessage) { m.Determinism.DateNowMs = -1 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := request(`return 1`)
			tc.mutate(&m)
			var in, out bytes.Buffer
			b := encode(m)
			_ = binary.Write(&in, binary.BigEndian, uint32(len(b)))
			in.Write(b)
			if err := serve(&in, &out, serveConfig{}); !errors.Is(err, errProtocol) {
				t.Fatalf("expected errProtocol for %s, got %v", tc.name, err)
			}
		})
	}
}

func TestRuntimeOwner(t *testing.T) {
	ctx := context.Background()
	p, err := instantiatePrewarmed(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	o := p.owner
	w := &worker{runMessage: request(""), ctx: ctx}
	o.bind(w)
	w.configureVM()
	callCtx, mod := w.context, w.module
	if o.current(callCtx, mod) != w {
		t.Fatal("wrong runtime owner")
	}
	wantProtocol := func(name string, f func()) {
		t.Helper()
		defer func() {
			if p, ok := recover().(*failure); !ok || p.Code != "RUN_PROTOCOL_ERROR" {
				t.Fatalf("%s: expected protocol failure, got %v", name, p)
			}
		}()
		f()
	}
	wantProtocol("already bound", func() { o.bind(&worker{ctx: ctx}) })
	wantProtocol("missing caller", func() { o.current(ctx, mod) })
	wantProtocol("wrong module", func() { o.current(callCtx, p.runtime.Module("env")) })
	// Trigger a real guest callback after the runtime's owner has changed.
	// A closure bound directly to w would bypass the runtime check.
	o.active = &worker{}
	w.fatal = nil
	func() {
		defer func() { _ = recover() }()
		w.eval(`console.log("test")`, "test.js", 0)
	}()
	if w.fatal == nil || w.fatal.Code != "RUN_PROTOCOL_ERROR" {
		t.Fatalf("callback accepted a different owner: %v", w.fatal)
	}
	o.release(w)
	wantProtocol("after teardown", func() { o.current(callCtx, mod) })
	wantProtocol("second claim", func() { o.bind(&worker{ctx: ctx}) })
}

func TestRuntimeOwnerReleasedOnUnwind(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	p, err := instantiatePrewarmed(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.close()
	w := &worker{runMessage: request(`throw new Error("failed")`), warmed: p, fastExit: true, ctx: ctx, cancel: cancel, out: io.Discard}
	w.Options.MemoryLimitBytes = defaultMemoryLimitBytes
	if _, problem := w.run(); problem == nil || problem.Code != "RUN_USER_SOURCE_ERROR" {
		t.Fatalf("unexpected failure: %v", problem)
	}
	if p.owner.active != nil || p.owner.module != nil || w.module != nil || w.context != nil {
		t.Fatal("retained runtime owner after fast-exit unwind")
	}
}

func TestResponseVariantFields(t *testing.T) {
	for _, variant := range []struct {
		name string
		typ  string
		base fields
	}{
		{"cancel", "cancel", fields{}},
		{"sync success", "sync-response", fields{"sequence": 1, "success": true, "payload": wireString("\xed\xa0\x80")}},
		{"sync failure", "sync-response", fields{"sequence": 1, "success": false, "error": fail("", "bad", nil), "dateNowMs": 0}},
		{"bridge success", "bridge-response", fields{"requestId": "test:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": 0}},
		{"bridge failure", "bridge-response", fields{"requestId": "test:bridge-1", "success": false, "error": fail("", "bad", nil), "dateNowMs": 0}},
	} {
		t.Run(variant.name, func(t *testing.T) {
			check := func(key string, value any, valid bool) {
				t.Helper()
				msg := maps.Clone(variant.base)
				if key != "" {
					msg[key] = value
				}
				var wire bytes.Buffer
				sender := worker{runMessage: request(""), out: &wire, outSeq: 2}
				sender.send(variant.typ, msg)
				ctx, cancel := context.WithCancelCause(context.Background())
				defer cancel(nil)
				w := worker{runMessage: request(""), issuedBridge: 1, issuedSync: 1}
				w.readResponses(&wire, cancel)
				if !valid {
					if context.Cause(ctx) != errProtocol || w.syncReply != nil || len(w.queued) != 0 {
						t.Fatalf("accepted %s=%v in %s", key, value, variant.name)
					}
					return
				}
				if context.Cause(ctx) != context.Canceled { // cancel or EOF after the valid reply
					t.Fatalf("rejected valid %s: %v", variant.name, context.Cause(ctx))
				}
				if variant.typ == "sync-response" && (w.syncReply == nil || (*w.syncReply.Success && *w.syncReply.Payload != "\xed\xa0\x80")) {
					t.Fatal("missing or altered sync reply")
				}
				if variant.typ == "bridge-response" && len(w.queued) != 1 {
					t.Fatal("missing bridge reply")
				}
			}
			check("", nil, true)
			for key, value := range (fields{"sequence": 0, "requestId": "", "dateNowMs": 0, "success": false, "error": fail("", "extra", nil), "payload": "[2]", "valueJson": "[3]"}) {
				check(key, nil, false)
				if _, present := variant.base[key]; !present {
					check(key, value, variant.typ == "sync-response" && key == "dateNowMs")
				}
			}
		})
	}
}

func TestResponseIsolationFaultInjection(t *testing.T) {
	t.Run("forged sentinel", func(t *testing.T) {
		s := start(t, request(`return await tools.a()`))
		s.expect("host-function-request", nil)
		s.expect("bridge-idle", nil)
		s.send(fields{"type": "bridge-response", "sentinel": otherSentinel, "requestId": "test:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": 1})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("bad frameSeq", func(t *testing.T) {
		s := start(t, request(`return await tools.a()`))
		s.expect("host-function-request", nil)
		s.expect("bridge-idle", nil)
		s.send(fields{"type": "bridge-response", "frameSeq": 99, "requestId": "test:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": 1})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("negative dateNowMs", func(t *testing.T) {
		s := start(t, request(`return await tools.a()`))
		s.expect("host-function-request", nil)
		s.expect("bridge-idle", nil)
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": -5})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("foreign requestId prefix", func(t *testing.T) {
		s := start(t, request(`return await tools.a()`))
		s.expect("host-function-request", nil)
		s.expect("bridge-idle", nil)
		s.send(fields{"type": "bridge-response", "requestId": "other:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": 1})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("duplicate requestId", func(t *testing.T) {
		s := start(t, request(`const [a, b] = await Promise.all([tools.a(), tools.b()]); return [a, b]`))
		s.expect("host-function-request", fields{"requestId": "test:bridge-1"})
		s.expect("host-function-request", fields{"requestId": "test:bridge-2"})
		s.expect("bridge-idle", nil)
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": 1})
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[2]", "dateNowMs": 2})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("unsolicited response before guest finishes", func(t *testing.T) {
		s := start(t, request(`await tools.a(); return 42`))
		s.expect("host-function-request", fields{"requestId": "test:bridge-1"})
		s.expect("bridge-idle", nil)
		// Send legitimate response followed immediately by an unsolicited response
		// for a request that was never issued.
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": 1})
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-2", "success": true, "valueJson": "[2]", "dateNowMs": 2})
		// Give readResponses a moment to enqueue or fail if needed; either way
		// the pre-result queue check or dequeue check must fail closed.
		got := s.expect("result", nil)
		if got["success"] == true {
			// If the worker raced ahead and finished before the second frame was
			// read from the pipe, verify that sending an unsolicited response BEFORE
			// the real response deterministically triggers RUN_PROTOCOL_ERROR.
			s2 := start(t, request(`await tools.a(); return 42`))
			s2.expect("host-function-request", fields{"requestId": "test:bridge-1"})
			s2.expect("bridge-idle", nil)
			s2.send(fields{"type": "bridge-response", "requestId": "test:bridge-99", "success": true, "valueJson": "[99]", "dateNowMs": 1})
			s2.failure("RUN_PROTOCOL_ERROR")
		} else if got["error"].(map[string]any)["code"] != "RUN_PROTOCOL_ERROR" {
			t.Fatalf("expected RUN_PROTOCOL_ERROR, got %v", got)
		}
	})

	t.Run("unknown field in response", func(t *testing.T) {
		s := start(t, request(`return await tools.a()`))
		s.expect("host-function-request", nil)
		s.expect("bridge-idle", nil)
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "success": true, "valueJson": "[1]", "dateNowMs": 1, "extra": true})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("prewarmed active already claimed fails closed", func(t *testing.T) {
		other := &worker{}
		w := &worker{
			runMessage: request(`return 1`),
			warmed: &prewarmed{
				memLimit: 16 << 20,
				owner:    &runtimeOwner{active: other},
			},
			ctx: context.Background(),
		}
		_, problem := w.run()
		if problem == nil || problem.Code != "RUN_PROTOCOL_ERROR" {
			t.Fatalf("expected RUN_PROTOCOL_ERROR when prewarmed active is already bound, got %v", problem)
		}
	})

	t.Run("prematurely queued bridge-response before request issued rejected", func(t *testing.T) {
		s := start(t, request(`const a = await tools.a(); const b = await tools.b(); return [a, b]`))
		s.expect("host-function-request", fields{"requestId": "test:bridge-1"})
		s.expect("bridge-idle", nil)
		// Send bridge-2 BEFORE guest has ever issued bridge-2.
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-2", "success": true, "valueJson": `["forged"]`, "dateNowMs": 1})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("cross-variant fields in response rejected", func(t *testing.T) {
		s := start(t, request(`return await tools.a()`))
		s.expect("host-function-request", nil)
		s.expect("bridge-idle", nil)
		s.send(fields{"type": "bridge-response", "requestId": "test:bridge-1", "sequence": 1, "success": true, "valueJson": "[1]", "dateNowMs": 1})
		s.failure("RUN_PROTOCOL_ERROR")
	})

	t.Run("CPU timeout during console sendFrame preserves monotonic frameSeq", func(t *testing.T) {
		req := request(`while (true) { console.log("abcdefghij"); }`)
		req.Options.CPUTimeoutMs = 15
		req.Options.TimeoutMs = 5000
		req.Options.MaxConsoleOutputBytes = 1024 * 1024
		s := start(t, req)
		for {
			var got fields
			if err := frame(s.stdout, &got); err != nil {
				t.Fatal(err)
			}
			if got["invocationId"] != "test" || got["sentinel"] != testSentinel || got["frameSeq"] != float64(s.inSeq) {
				t.Fatalf("frameSeq/sentinel mismatch at seq %d: got %v", s.inSeq, got)
			}
			s.inSeq++
			if got["type"] == "console" {
				continue
			}
			if got["type"] != "result" {
				t.Fatalf("expected console or result, got %v", got)
			}
			if got["success"] != false {
				t.Fatalf("expected failure result, got %v", got)
			}
			errObj := got["error"].(map[string]any)
			if errObj["code"] != "RUN_CPU_TIMEOUT" {
				t.Fatalf("expected RUN_CPU_TIMEOUT, got %v", errObj)
			}
			break
		}
		s.expect("ready", nil)
	})
}
