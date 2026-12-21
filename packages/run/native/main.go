package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/tetratelabs/wazero"
)

const maxFrame = 64 << 20

// Set via -ldflags "-X main.sourceDigest=<sha256>" during build-native.mjs so
// verify-native.mjs can verify Go sources are not stale before prepack.
var sourceDigest = "dev"

type fields map[string]any
type runMessage struct {
	Type, InvocationID, Sentinel, SourceType, BridgeRequestAccounting string
	FrameSeq                                                          int
	WrappedSource                                                     jsString
	HostFunctionNamespaces, SyncHostFunctionNamespaces                []string
	Determinism                                                       struct {
		DateNowMs  int64
		RandomSeed string
	}
	ModuleLoader bool
	Options      struct {
		TimeoutMs, ExecutionTimeoutMs, CPUTimeoutMs                         int
		MaxBridgeRequests, MaxConsoleOutputBytes, MaxHostFunctionInputBytes int
		MemoryLimitBytes, MaxStackSizeBytes, MaxResultBytes                 int
	}
}

type serveConfig struct {
	cacheDir       string
	interpret      bool
	sandboxed      bool
	fastExit       bool
	enforceOneShot bool
	oneShotGuard   *atomic.Bool
}

var processServed atomic.Bool

type response struct {
	wireBytes                               int
	Type, InvocationID, Sentinel, RequestID string
	FrameSeq                                int
	Sequence                                int
	Success                                 *bool
	DateNowMs                               *int64
	Payload, ValueJSON                      *jsString
	Error                                   *failure
}

// Decode each field once, directly into its typed destination. In particular,
// null is not an absent optional field, and payloads must retain JS code units.
func (m *response) decode(dec *json.Decoder) error {
	start, err := dec.Token()
	if err != nil || start != json.Delim('{') {
		return errProtocol
	}
	remaining := map[string]any{
		"type": &m.Type, "invocationId": &m.InvocationID, "sentinel": &m.Sentinel, "frameSeq": &m.FrameSeq,
		"requestId": &m.RequestID, "sequence": &m.Sequence, "success": &m.Success, "dateNowMs": &m.DateNowMs,
		"payload": &m.Payload, "valueJson": &m.ValueJSON, "error": &m.Error,
	}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return errProtocol
		}
		name, ok := key.(string)
		dst := remaining[name]
		if !ok || dst == nil || dec.Decode(dst) != nil {
			return errProtocol
		}
		delete(remaining, name)
	}
	if end, err := dec.Token(); err != nil || end != json.Delim('}') {
		return errProtocol
	}

	has := func(key string) bool { return remaining[key] == nil }
	var value *jsString
	switch m.Type {
	case "cancel":
		if has("requestId") || has("sequence") || has("success") || has("dateNowMs") || has("payload") || has("valueJson") || has("error") {
			return errProtocol
		}
		return nil
	case "sync-response":
		if m.Sequence < 1 || has("requestId") || has("valueJson") {
			return errProtocol
		}
		value = m.Payload
	case "bridge-response":
		if m.RequestID == "" || m.DateNowMs == nil || has("sequence") || has("payload") {
			return errProtocol
		}
		value = m.ValueJSON
	default:
		return errProtocol
	}
	if m.Success == nil || (has("dateNowMs") && (m.DateNowMs == nil || *m.DateNowMs < 0 || *m.DateNowMs > (1<<53)-1)) {
		return errProtocol
	}
	if *m.Success {
		if value == nil || *value == "" || has("error") {
			return errProtocol
		}
	} else if m.Error == nil || has("payload") || has("valueJson") {
		return errProtocol
	}
	return nil
}

func isWireSentinel(s string) bool {
	if len(s) != 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

type failure struct {
	Name    string `json:"name"`
	Message string `json:"message"`
	Code    string `json:"code,omitempty"`
	Stack   string `json:"stack,omitempty"`
	Details any    `json:"details,omitempty"`
}

func fail(code, message string, details fields) *failure {
	problem := &failure{Name: "RunError", Code: code, Message: message}
	if details != nil {
		problem.Details = details
	}
	return problem
}

func protocol() *failure { return fail("RUN_PROTOCOL_ERROR", "Invalid worker protocol message.", nil) }

func frame(r io.Reader, dest any) error {
	var n uint32
	if err := binary.Read(r, binary.BigEndian, &n); err != nil {
		return err
	}
	if n == 0 || n > maxFrame {
		return errors.New("invalid frame length")
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(r, b); err != nil {
		return err
	}
	if !utf8.Valid(b) {
		return errors.New("invalid UTF-8")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if m, ok := dest.(*response); ok {
		*m = response{wireBytes: int(n) + 4}
		if err := m.decode(dec); err != nil {
			return err
		}
	} else if err := dec.Decode(dest); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("trailing data in frame")
	}
	return nil
}

func encode(value any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		panic(err)
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
}

// Preflight whether a nested JSON string plus its outer envelope fits within
// maxFrame after Go's encoding/json escaping (up to 6x input size).
// Go 1.24's encoding/json uses 2-byte escapes for ", \, \n, \r, \t, \b, \f
// and 6-byte \u00xx escapes for all other control bytes (< 32).
func stringFitsFrame(envelopeBytes int, value string) bool {
	if envelopeBytes > maxFrame {
		return false
	}
	if len(value) < (maxFrame-envelopeBytes-1024)/6 {
		return true
	}
	remaining := maxFrame - envelopeBytes - len(value)
	for i := 0; i < len(value) && remaining >= 0; {
		c := value[i]
		switch {
		case c == '"' || c == '\\' || c == '\n' || c == '\r' || c == '\t' || c == '\b' || c == '\f':
			remaining--
		case c < 32:
			remaining -= 5
		case startsWithSurrogate(value[i:]):
			// wireString encodes a three-byte WTF-8 unit as one six-byte escape.
			remaining -= 3
			i += 2
		case c >= utf8.RuneSelf:
			r, size := utf8.DecodeRuneInString(value[i:])
			i += size - 1
			if size == 1 {
				remaining -= 5
			} else if r == '\u2028' || r == '\u2029' {
				remaining -= 3
			}
		}
		i++
	}
	return remaining >= 0
}

func (w *worker) nextOutSeq() int {
	if w.outSeq <= 0 {
		return 1
	}
	return w.outSeq
}

func (w *worker) resultFits(value string) bool {
	envelope := len(encode(fields{
		"type":         "result",
		"invocationId": w.InvocationID,
		"sentinel":     w.Sentinel,
		"frameSeq":     w.nextOutSeq(),
		"success":      true,
		"valueJson":    "",
	}))
	return stringFitsFrame(envelope, value)
}

func (w *worker) syncRequestFits(kind int, name, payload string) bool {
	envelope := len(encode(fields{
		"type":         "sync-request",
		"invocationId": w.InvocationID,
		"sentinel":     w.Sentinel,
		"frameSeq":     w.nextOutSeq(),
		"sequence":     w.sequence + 1,
		"requestIndex": w.requests + 1,
		"kind":         kind,
		"name":         wireString(name),
		"payload":      "",
	}))
	return stringFitsFrame(envelope, payload)
}

func (w *worker) hostRequestFits(name, input string) bool {
	nextRequest := w.requests + 1
	id := fmt.Sprintf("%s:bridge-%d", w.InvocationID, nextRequest-w.sequence)
	envelope := len(encode(fields{
		"type":             "host-function-request",
		"invocationId":     w.InvocationID,
		"sentinel":         w.Sentinel,
		"frameSeq":         w.nextOutSeq(),
		"hostFunctionName": wireString(name),
		"inputJson":        "",
		"requestId":        id,
		"requestIndex":     nextRequest,
	}))
	return stringFitsFrame(envelope, input)
}

func (w *worker) sendFrame(kind string, msg fields) error {
	if kind == "result" && msg["success"] == true {
		value := msg["valueJson"].(string)
		if w.resultFits(value) {
			msg["valueJson"] = wireString(value)
		} else {
			msg = fields{"success": false, "error": fail("RUN_SERIALIZATION_ERROR", fmt.Sprintf("Encoded result exceeds the %d byte frame limit.", maxFrame), fields{"maxBytes": maxFrame})}
		}
	}
	if msg == nil {
		msg = fields{}
	}
	// Pause guest CPU accounting before allocating frameSeq so that if w.pause()/w.check()
	// panics (CPU timeout, wall timeout, cancel, or protocol fault), frameSeq is never skipped
	// before serve() emits the terminal result frame.
	paused := !w.started.IsZero()
	if paused {
		w.pause()
		defer w.resume()
	}
	seq := w.nextOutSeq()
	msg["type"] = kind
	msg["invocationId"] = w.InvocationID
	msg["sentinel"] = w.Sentinel
	msg["frameSeq"] = seq
	b := encode(msg)
	if len(b) > maxFrame {
		return errProtocol
	}
	w.outSeq = seq + 1
	if err := binary.Write(w.out, binary.BigEndian, uint32(len(b))); err != nil {
		return err
	}
	if _, err := w.out.Write(b); err != nil {
		return err
	}
	return nil
}

func (w *worker) send(kind string, msg fields) {
	if err := w.sendFrame(kind, msg); err != nil {
		if errors.Is(err, errProtocol) {
			panic(protocol())
		}
		panic(err)
	}
}

// Only the interpreter goroutine touches guest memory and request accounting.
// Cancellation must also reach a worker busy in Wasm or blocked on a sync call.
func (w *worker) readResponses(r io.Reader, cancel context.CancelCauseFunc) {
	expectedHostSeq := 2
	for {
		var m response
		err := frame(r, &m)
		if err == io.EOF {
			cancel(context.Canceled)
			return
		}
		if err != nil || m.InvocationID != w.InvocationID || m.Sentinel != w.Sentinel || m.FrameSeq != expectedHostSeq {
			cancel(errProtocol)
			return
		}
		expectedHostSeq++
		if m.Type == "cancel" {
			cancel(context.Canceled)
			return
		}
		if err := w.enqueue(m); err != nil {
			cancel(err)
			return
		}
	}
}

var errProtocol = errors.New("protocol")
var errCPU = errors.New("cpu")
var errQueue = errors.New("response queue limit")

func precompile(cacheDir string) error {
	// Reduce GC pauses during one-shot SSA compilation; restore for tests.
	prevGC := debug.SetGCPercent(800)
	defer debug.SetGCPercent(prevGC)
	ctx := context.Background()
	cache, err := wazero.NewCompilationCacheWithDir(cacheDir)
	if err != nil {
		return err
	}
	defer cache.Close(ctx)
	// Must match runtime config (WithCloseOnContextDone(true) emits loop
	// termination checks; WithDebugInfoEnabled(false) omits unused source maps).
	r := wazero.NewRuntimeWithConfig(
		ctx,
		wazero.NewRuntimeConfig().
			WithCompilationCache(cache).
			WithCloseOnContextDone(true).
			WithDebugInfoEnabled(false),
	)
	defer r.Close(ctx)
	compiled, err := r.CompileModule(ctx, quickJS)
	if err != nil {
		return err
	}
	return compiled.Close(ctx)
}

func serve(r io.Reader, out io.Writer, cfg serveConfig) error {
	if cfg.enforceOneShot {
		guard := cfg.oneShotGuard
		if guard == nil {
			guard = &processServed
		}
		if !guard.CompareAndSwap(false, true) {
			return errProtocol
		}
	}
	// Pre-load the AOT cache and instantiate the pristine Wizer snapshot while
	// waiting for the single run frame (enables zero-overhead standby processes).
	var warmed *prewarmed
	if cfg.cacheDir != "" && !cfg.interpret {
		var err error
		warmed, err = prewarmRuntime(cfg.cacheDir)
		if err != nil {
			return err
		}
		if !cfg.fastExit {
			defer func() {
				if warmed != nil {
					warmed.close()
				}
			}()
		}
	}

	var m runMessage
	if err := frame(r, &m); err != nil {
		if warmed != nil {
			warmed.close()
		}
		return err
	}
	o := m.Options
	if m.Type != "run" || m.InvocationID == "" || len(m.InvocationID) > 512 ||
		!isWireSentinel(m.Sentinel) || m.FrameSeq != 1 || m.Determinism.DateNowMs < 0 ||
		(m.SourceType != "module" && m.SourceType != "function-body") ||
		(m.BridgeRequestAccounting != "admitted" && m.BridgeRequestAccounting != "attempts") {
		return errProtocol
	}
	for _, limit := range []int{
		o.TimeoutMs, o.ExecutionTimeoutMs, o.CPUTimeoutMs,
		o.MaxBridgeRequests, o.MaxConsoleOutputBytes, o.MaxHostFunctionInputBytes,
		o.MemoryLimitBytes, o.MaxStackSizeBytes, o.MaxResultBytes,
	} {
		if limit <= 0 || limit > 2147483647 {
			return errProtocol
		}
	}
	ctx, stop := context.WithTimeout(context.Background(), time.Duration(o.ExecutionTimeoutMs)*time.Millisecond)
	defer stop()
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	w := &worker{
		runMessage:    m,
		out:           out,
		cacheDir:      cfg.cacheDir,
		interpret:     cfg.interpret,
		sandboxed:     cfg.sandboxed,
		fastExit:      cfg.fastExit,
		warmed:        warmed,
		wake:          make(chan struct{}, 1),
		ctx:           ctx,
		cancel:        cancel,
		pending:       make(map[string]deferred),
		seenResponses: make(map[string]struct{}),
		outSeq:        1,
		consoleBudget: o.MaxConsoleOutputBytes,
	}
	warmed = nil
	go w.readResponses(r, cancel)
	value, problem := w.run()
	w.mu.Lock()
	unconsumed := len(w.queued) != 0 || w.syncReply != nil
	unsolicited := false
	for _, queued := range w.queued {
		if _, ok := w.pending[queued.RequestID]; !ok {
			unsolicited = true
			break
		}
	}
	protocolFault := context.Cause(w.ctx) == errProtocol
	w.mu.Unlock()
	if protocolFault || unsolicited || (problem == nil && unconsumed) {
		problem = protocol()
	}
	if problem != nil {
		if len(encode(problem)) > 64<<10 {
			problem.Stack = ""
			problem.Details = nil
		}
		if len(encode(problem)) > 64<<10 {
			problem.Code = "RUN_ERROR"
			problem.Name = "Error"
			problem.Message = "Guest error could not be serialized within limits."
		}
		if err := w.sendFrame("result", fields{"success": false, "error": problem}); err != nil {
			return err
		}
	} else {
		if err := w.sendFrame("result", fields{"success": true, "valueJson": value}); err != nil {
			return err
		}
	}
	return w.sendFrame("ready", nil)
}

func main() {
	cfg := serveConfig{sandboxed: true, fastExit: true, enforceOneShot: true}
	args := os.Args[1:]
	expectedParentPID := 0
	if len(args) >= 1 && args[0] == "--jail" {
		if runtime.GOOS == "windows" {
			os.Exit(runWindowsJail(args[1:]))
		}
		if runtime.GOOS != "linux" || len(args) < 3 || args[1] != "--parent-pid" {
			os.Exit(2)
		}
		pid, err := strconv.Atoi(args[2])
		if err != nil || pid <= 0 {
			os.Exit(2)
		}
		expectedParentPID = pid
		args = args[3:]
	}
	mode := "run"
	precompileDir := ""
	switch len(args) {
	case 0:
	case 1:
		switch args[0] {
		case "--interpret":
			mode = "interpret"
			cfg.interpret = true
		case "--source-digest":
			if expectedParentPID != 0 {
				os.Exit(2)
			}
			fmt.Println(sourceDigest)
			return
		default:
			os.Exit(2)
		}
	case 2:
		switch args[0] {
		case "--precompile":
			mode = "precompile"
			precompileDir = args[1]
		case "--cache":
			cfg.cacheDir = args[1]
		default:
			os.Exit(2)
		}
	default:
		os.Exit(2)
	}
	if expectedParentPID != 0 {
		targetDir := cfg.cacheDir
		if mode == "precompile" {
			targetDir = precompileDir
		}
		if targetDir != "" {
			absDir, err := filepath.Abs(targetDir)
			if err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
			if mode == "precompile" {
				precompileDir = absDir
			} else {
				cfg.cacheDir = absDir
			}
			targetDir = absDir
		}
		if err := prepareLinuxSelfJail(mode, targetDir, expectedParentPID); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
	if mode == "precompile" {
		if err := precompile(precompileDir); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	// Reduce GC overhead for short-lived one-shot invocations.
	debug.SetGCPercent(400)
	if err := serve(os.Stdin, os.Stdout, cfg); err != nil {
		os.Exit(1)
	}
	os.Exit(0)
}

type worker struct {
	runMessage
	vm
	ctx       context.Context
	cancel    context.CancelCauseFunc
	timer     *time.Timer
	out       io.Writer
	cacheDir  string
	interpret bool
	sandboxed bool
	fastExit  bool
	warmed    *prewarmed

	// Reading stdin must never wait for guest progress: EOF or cancellation
	// can arrive behind a response while the guest is spinning. Only the
	// calling goroutine can resume Wasm; the reader fills this bounded inbox.
	mu            sync.Mutex
	wake          chan struct{}
	queued        []response
	queuedBytes   int
	syncReply     *response
	seenResponses map[string]struct{}
	lastSyncSeq   int
	issuedSync    int
	issuedBridge  int

	pending map[string]deferred

	outSeq                                  int
	attempts, requests, responses, sequence int
	consoleBudget                           int

	elapsed time.Duration
	started time.Time
	fatal   *failure
}

// Also enforce CPU time during long engine operations that don't invoke
// QuickJS's interrupt hook. Only arm the timer while running guest code.
func (w *worker) resume() {
	w.started = time.Now()
	remaining := time.Duration(w.Options.CPUTimeoutMs)*time.Millisecond - w.elapsed
	deadline, _ := w.ctx.Deadline()
	if w.started.Add(remaining).Before(deadline) {
		w.timer = time.AfterFunc(remaining, func() { w.cancel(errCPU) })
	}
}

func (w *worker) pause() {
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
	w.check()
	w.elapsed += time.Since(w.started)
	w.started = time.Time{}
}

// Stop CPU accounting once guest execution ends (on both success and unwind)
// so Wasm runtime teardown is not charged against guest CPU time.
func (w *worker) stopGuestAccounting(checkLimit bool) {
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
	if !w.started.IsZero() {
		if checkLimit {
			w.check()
		}
		w.elapsed += time.Since(w.started)
		w.started = time.Time{}
	}
}

func (w *worker) limit() *failure {
	if w.fatal != nil {
		return w.fatal
	}
	cause := context.Cause(w.ctx)
	switch cause {
	case errQueue:
		return fail("RUN_BRIDGE_LIMIT", fmt.Sprintf("Queued bridge responses exceed the %d byte limit.", maxFrame), fields{"maxBytes": maxFrame})
	case errProtocol:
		return protocol()
	case context.Canceled:
		return fail("RUN_ABORTED", "Worker execution cancelled by host", nil)
	}
	deadline, hasDeadline := w.ctx.Deadline()
	now := time.Now()
	if !w.started.IsZero() || cause == errCPU {
		cpu := w.Options.CPUTimeoutMs
		expires := w.started.Add(time.Duration(cpu)*time.Millisecond - w.elapsed)
		if cause == errCPU || (now.After(expires) && (!hasDeadline || expires.Before(deadline))) {
			return fail("RUN_CPU_TIMEOUT", fmt.Sprintf("JavaScript runtime exceeded its CPU time limit of %dms.", cpu), fields{"cpuTimeoutMs": cpu})
		}
	}
	if (hasDeadline && now.After(deadline)) || errors.Is(cause, context.DeadlineExceeded) {
		ms := w.Options.TimeoutMs
		return fail("RUN_TIMEOUT", fmt.Sprintf("JavaScript runtime execution timed out after %dms.", ms), fields{"timeoutMs": ms})
	}
	return nil
}

func (w *worker) check() {
	if err := w.limit(); err != nil {
		w.fatal = err
		panic(err)
	}
}

func parsePositiveDecimal(s string) (int, bool) {
	if len(s) == 0 || s[0] == '0' {
		return 0, false
	}
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		if n > (math.MaxInt-int(c-'0'))/10 {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	return n, n > 0
}

func (w *worker) enqueue(m response) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if m.Type == "sync-response" {
		if w.syncReply != nil || m.Sequence != w.lastSyncSeq+1 || m.Sequence > w.issuedSync {
			return errProtocol
		}
		w.lastSyncSeq = m.Sequence
		w.syncReply = &m
	} else {
		prefix := w.InvocationID + ":bridge-"
		if !strings.HasPrefix(m.RequestID, prefix) {
			return errProtocol
		}
		bridgeNum, ok := parsePositiveDecimal(m.RequestID[len(prefix):])
		if !ok || bridgeNum > w.issuedBridge {
			return errProtocol
		}
		if w.seenResponses == nil {
			w.seenResponses = make(map[string]struct{})
		}
		if _, dup := w.seenResponses[m.RequestID]; dup {
			return errProtocol
		}
		if len(w.queued) >= w.Options.MaxBridgeRequests {
			return errProtocol
		}
		if m.wireBytes > maxFrame-w.queuedBytes {
			return errQueue
		}
		w.seenResponses[m.RequestID] = struct{}{}
		w.queuedBytes += m.wireBytes
		w.queued = append(w.queued, m)
	}
	select {
	case w.wake <- struct{}{}:
	default:
	}
	return nil
}

func (w *worker) dequeue(synchronous bool) (response, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.queued) > len(w.pending) || (w.syncReply != nil && (!synchronous || w.syncReply.Sequence != w.sequence)) {
		w.fatal = protocol()
		panic(w.fatal)
	}
	if synchronous {
		if w.syncReply == nil {
			return response{}, false
		}
		m := *w.syncReply
		w.syncReply = nil
		return m, true
	}
	if len(w.queued) == 0 {
		return response{}, false
	}
	m := w.queued[0]
	w.queued[0] = response{}
	w.queued = w.queued[1:]
	w.queuedBytes -= m.wireBytes
	return m, true
}

func (w *worker) receive(synchronous bool) response {
	w.pause()
	for {
		w.check()
		if m, ok := w.dequeue(synchronous); ok {
			w.resume()
			return m
		}
		select {
		case <-w.ctx.Done():
			panic(context.Cause(w.ctx))
		case <-w.wake:
		}
	}
}
