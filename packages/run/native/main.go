package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
	"unicode/utf8"
)

const maxFrame = 64 << 20

type fields map[string]any
type runMessage struct {
	Type, InvocationID, SourceType, BridgeRequestAccounting string
	SetupSource, WrappedSource, ErrorSource                 string
	Determinism                                             struct {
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

type response struct {
	wireBytes                     int
	Type, InvocationID, RequestID string
	Sequence                      int
	Success                       *bool
	DateNowMs                     *int64
	Payload, ValueJSON            *string
	Error                         *failure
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
	if m, ok := dest.(*response); ok {
		m.wireBytes = int(n) + 4
	}
	return json.Unmarshal(b, dest)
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

// Include the envelope and escaping of the nested JSON string in the limit.
// Large values can exceed the wire budget even when maxResultBytes permits
// them. Preflight before allocating the expanded frame (up to 6x the input).
func (w *worker) resultFits(value string) bool {
	if len(value) < (maxFrame-4096)/6 {
		return true
	} // invocationId <= 512 bytes
	remaining := maxFrame - len(encode(fields{"type": "result", "invocationId": w.InvocationID, "success": true, "valueJson": ""})) - len(value)
	for i := 0; i < len(value) && remaining >= 0; {
		c := value[i]
		switch {
		case c == '"' || c == '\\' || c == '\n' || c == '\r' || c == '\t' || c == '\b' || c == '\f':
			remaining--
		case c < 32:
			remaining -= 5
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

func (w *worker) send(kind string, msg fields) {
	if kind == "result" && msg["success"] == true && !w.resultFits(msg["valueJson"].(string)) {
		msg = fields{"success": false, "error": fail("RUN_SERIALIZATION_ERROR", fmt.Sprintf("Encoded result exceeds the %d byte frame limit.", maxFrame), fields{"maxBytes": maxFrame})}
	}
	if msg == nil {
		msg = fields{}
	}
	msg["type"] = kind
	msg["invocationId"] = w.InvocationID
	b := encode(msg)
	if len(b) > maxFrame {
		panic(protocol())
	}
	if err := binary.Write(w.out, binary.BigEndian, uint32(len(b))); err != nil {
		panic(err)
	}
	if _, err := w.out.Write(b); err != nil {
		panic(err)
	}
}

// Only the interpreter goroutine touches guest memory and request accounting.
// Cancellation must also reach a worker busy in Wasm or blocked on a sync call.
func (w *worker) readResponses(r io.Reader, cancel context.CancelCauseFunc) {
	for {
		var m response
		err := frame(r, &m)
		if err == io.EOF {
			cancel(context.Canceled)
			return
		}
		if err != nil || m.InvocationID != w.InvocationID {
			cancel(errProtocol)
			return
		}
		switch m.Type {
		case "cancel":
			cancel(context.Canceled)
			return
		case "sync-response", "bridge-response":
			if m.Success == nil || (!*m.Success && m.Error == nil) ||
				(m.Type == "sync-response" && (*m.Success && m.Payload == nil || m.Sequence < 1)) ||
				(m.Type == "bridge-response" && (*m.Success && m.ValueJSON == nil || m.RequestID == "" || m.DateNowMs == nil)) {
				cancel(errProtocol)
				return
			}
			if err := w.enqueue(m); err != nil {
				cancel(err)
				return
			}
		default:
			cancel(errProtocol)
			return
		}
	}
}

var errProtocol = errors.New("protocol")
var errCPU = errors.New("cpu")
var errQueue = errors.New("response queue limit")

func serve(r io.Reader, out io.Writer) error {
	var m runMessage
	if err := frame(r, &m); err != nil {
		return err
	}
	o := m.Options
	if m.Type != "run" || m.InvocationID == "" || len(m.InvocationID) > 512 ||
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
		runMessage: m, out: out, wake: make(chan struct{}, 1), ctx: ctx, cancel: cancel,
		pending: make(map[string]deferred), consoleBudget: o.MaxConsoleOutputBytes,
	}
	go w.readResponses(r, cancel)
	value, problem := w.run()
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
		w.send("result", fields{"success": false, "error": problem})
	} else {
		w.send("result", fields{"success": true, "valueJson": value})
	}
	w.send("ready", nil)
	return nil
}

func main() {
	if err := serve(os.Stdin, os.Stdout); err != nil {
		os.Exit(1)
	}
}

type worker struct {
	runMessage
	vm
	ctx    context.Context
	cancel context.CancelCauseFunc
	timer  *time.Timer
	out    io.Writer

	// Reading stdin must never wait for guest progress: EOF or cancellation
	// can arrive behind a response while the guest is spinning. Only the
	// calling goroutine can resume Wasm; the reader fills this bounded inbox.
	mu          sync.Mutex
	wake        chan struct{}
	queued      []response
	queuedBytes int
	syncReply   *response

	pending map[string]deferred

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

func (w *worker) limit() *failure {
	if w.fatal != nil {
		return w.fatal
	}
	switch context.Cause(w.ctx) {
	case errQueue:
		return fail("RUN_BRIDGE_LIMIT", fmt.Sprintf("Queued bridge responses exceed the %d byte limit.", maxFrame), fields{"maxBytes": maxFrame})
	case errProtocol:
		return protocol()
	case context.Canceled:
		return fail("RUN_ABORTED", "Worker execution cancelled by host", nil)
	}
	deadline, _ := w.ctx.Deadline()
	now := time.Now()
	if !w.started.IsZero() || context.Cause(w.ctx) == errCPU {
		cpu := w.Options.CPUTimeoutMs
		expires := w.started.Add(time.Duration(cpu)*time.Millisecond - w.elapsed)
		if context.Cause(w.ctx) == errCPU || (now.After(expires) && expires.Before(deadline)) {
			return fail("RUN_CPU_TIMEOUT", fmt.Sprintf("JavaScript runtime exceeded its CPU time limit of %dms.", cpu), fields{"cpuTimeoutMs": cpu})
		}
	}
	if now.After(deadline) {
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

func (w *worker) enqueue(m response) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if m.Type == "sync-response" {
		if w.syncReply != nil {
			return errProtocol
		}
		w.syncReply = &m
	} else {
		if len(w.queued) >= w.Options.MaxBridgeRequests {
			return errProtocol
		}
		if m.wireBytes > maxFrame-w.queuedBytes {
			return errQueue
		}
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
	defer w.resume()
	for {
		w.check()
		if m, ok := w.dequeue(synchronous); ok {
			return m
		}
		select {
		case <-w.ctx.Done():
			panic(context.Cause(w.ctx))
		case <-w.wake:
		}
	}
}
