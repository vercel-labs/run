package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
	"github.com/tetratelabs/wazero/sys"
)

const (
	// Maximum combined stdout + stderr capture size allowed inside one 64 MiB wire frame.
	maxWasmOutputLimit   = 16 << 20
	maxWasmArgsCount     = 1024
	maxWasmEnvCount      = 1024
	maxWasmFilesCount    = 1024
	maxWasmErrMessage    = 2048
	maxWasiDateNowMs     = 18_446_744_073_709 // floor((2^64 - 1) / 1e6) ns
	maxWasmTables        = 16
	maxWasmTableElements = 65536 // 65536 * 8 bytes = 512 KiB max aggregate table storage
	maxWasmTypes         = 65536
	maxWasmFunctions     = 100000
	maxWasmGlobals       = 65536
	maxWasmElements      = 65536
	maxWasmDataSegments  = 65536
)

type wasmValueWire struct {
	Type string `json:"type"`
	Bits string `json:"bits"`
}

type wasmFileWire struct {
	Path          string `json:"path"`
	ContentBase64 string `json:"contentBase64"`
}

type wasmDeterminismWire struct {
	DateNowMs  *int64 `json:"dateNowMs,omitempty"`
	RandomSeed string `json:"randomSeed,omitempty"`
}

type wasmRunMessage struct {
	Type         string               `json:"type"`
	InvocationID string               `json:"invocationId"`
	Sentinel     string               `json:"sentinel"`
	FrameSeq     int                  `json:"frameSeq"`
	WasmBase64   string               `json:"wasmBase64"`
	ExportName   string               `json:"exportName,omitempty"`
	FunctionArgs []wasmValueWire      `json:"functionArgs,omitempty"`
	Args         []string             `json:"args,omitempty"`
	Env          map[string]string    `json:"env,omitempty"`
	StdinBase64  string               `json:"stdinBase64,omitempty"`
	Files        []wasmFileWire       `json:"files,omitempty"`
	Determinism  *wasmDeterminismWire `json:"determinism,omitempty"`
	Options      struct {
		TimeoutMs        int `json:"timeoutMs"`
		MemoryLimitBytes int `json:"memoryLimitBytes"`
		MaxModuleBytes   int `json:"maxModuleBytes"`
		MaxStdoutBytes   int `json:"maxStdoutBytes"`
		MaxStderrBytes   int `json:"maxStderrBytes"`
		MaxStdinBytes    int `json:"maxStdinBytes"`
		MaxFileBytes     int `json:"maxFileBytes"`
	} `json:"options"`
}

type cappedBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(p) == 0 {
		return 0, nil
	}
	remaining := c.limit - c.buf.Len()
	if remaining <= 0 {
		c.truncated = true
		return len(p), nil
	}
	if len(p) > remaining {
		_, _ = c.buf.Write(p[:remaining])
		c.truncated = true
		return len(p), nil
	}
	_, _ = c.buf.Write(p)
	return len(p), nil
}

func (c *cappedBuffer) snapshot() ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]byte, c.buf.Len())
	copy(out, c.buf.Bytes())
	return out, c.truncated
}

// deterministicRandReader generates a reproducible byte stream from a seed
// using SHA-256 in counter mode (stdlib-only, zero extra dependencies).
type deterministicRandReader struct {
	mu      sync.Mutex
	seed    []byte
	counter uint64
	buf     [32]byte
	offset  int
}

func newDeterministicRandReader(seed []byte) *deterministicRandReader {
	seedCopy := make([]byte, len(seed))
	copy(seedCopy, seed)
	return &deterministicRandReader{
		seed:   seedCopy,
		offset: 32,
	}
}

func (d *deterministicRandReader) Read(p []byte) (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	written := 0
	for written < len(p) {
		if d.offset >= len(d.buf) {
			h := sha256.New()
			_, _ = h.Write(d.seed)
			var ctr [8]byte
			binary.BigEndian.PutUint64(ctr[:], d.counter)
			_, _ = h.Write(ctr[:])
			d.counter++
			copy(d.buf[:], h.Sum(nil))
			d.offset = 0
		}
		n := copy(p[written:], d.buf[d.offset:])
		d.offset += n
		written += n
	}
	return written, nil
}

// memFS is a strictly read-only, in-memory io/fs.FS implementation for WASI
// virtual files. It never touches the host filesystem.
type memFS struct {
	files   map[string][]byte
	dirs    map[string][]string
	modTime time.Time
}

func buildMemFS(entries []wasmFileWire, maxTotalBytes int, modTime time.Time) (*memFS, *failure) {
	if len(entries) > maxWasmFilesCount {
		return nil, &failure{
			Code:    "RUN_WASM_INVALID_ARGUMENTS",
			Name:    "RangeError",
			Message: fmt.Sprintf("Too many virtual files (maximum %d).", maxWasmFilesCount),
		}
	}
	m := &memFS{
		files:   make(map[string][]byte, len(entries)),
		dirs:    map[string][]string{".": nil},
		modTime: modTime,
	}
	dirSet := map[string]map[string]struct{}{
		".": {},
	}
	totalBytes := 0
	for _, entry := range entries {
		norm, ok := normalizeVirtualPath(entry.Path)
		if !ok {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: "Invalid virtual file path.",
			}
		}
		if _, exists := m.files[norm]; exists {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: "Duplicate virtual file path.",
			}
		}
		if _, isDir := dirSet[norm]; isDir {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: "Virtual file path conflicts with a directory.",
			}
		}
		raw, err := decodeBase64Bounded(entry.ContentBase64, maxTotalBytes-totalBytes)
		if err != nil {
			if errors.Is(err, errPayloadTooLarge) {
				return nil, &failure{
					Code:    "RUN_SOURCE_TOO_LARGE",
					Name:    "RunSourceTooLargeError",
					Message: fmt.Sprintf("Virtual files exceed maximum size of %d bytes.", maxTotalBytes),
					Details: fields{"bytes": totalBytes + base64.StdEncoding.DecodedLen(len(entry.ContentBase64)), "maxBytes": maxTotalBytes},
				}
			}
			return nil, protocol()
		}
		totalBytes += len(raw)
		parts := strings.Split(norm, "/")
		parent := "."
		for i := 0; i < len(parts)-1; i++ {
			seg := parts[i]
			nextDir := seg
			if parent != "." {
				nextDir = parent + "/" + seg
			}
			if _, isFile := m.files[nextDir]; isFile {
				return nil, &failure{
					Code:    "RUN_WASM_INVALID_ARGUMENTS",
					Name:    "TypeError",
					Message: "Virtual file path conflicts with a directory.",
				}
			}
			if dirSet[nextDir] == nil {
				dirSet[nextDir] = map[string]struct{}{}
			}
			dirSet[parent][seg] = struct{}{}
			parent = nextDir
		}
		dirSet[parent][parts[len(parts)-1]] = struct{}{}
		m.files[norm] = raw
	}
	for dir, children := range dirSet {
		names := make([]string, 0, len(children))
		for name := range children {
			names = append(names, name)
		}
		sort.Strings(names)
		m.dirs[dir] = names
	}
	return m, nil
}

func normalizeVirtualPath(raw string) (string, bool) {
	if raw == "" || strings.ContainsRune(raw, 0) || strings.ContainsRune(raw, '\\') {
		return "", false
	}
	trimmed := strings.TrimPrefix(raw, "/")
	if trimmed == "" || strings.HasSuffix(trimmed, "/") {
		return "", false
	}
	parts := strings.Split(trimmed, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", false
		}
	}
	joined := strings.Join(parts, "/")
	if !fs.ValidPath(joined) {
		return "", false
	}
	return joined, true
}

func (m *memFS) Open(name string) (fs.File, error) {
	if !fs.ValidPath(name) {
		return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrInvalid}
	}
	if data, ok := m.files[name]; ok {
		return &memFile{
			name:    path.Base(name),
			data:    data,
			modTime: m.modTime,
		}, nil
	}
	if children, ok := m.dirs[name]; ok {
		return &memDir{
			fs:       m,
			dirPath:  name,
			name:     path.Base(name),
			children: children,
			modTime:  m.modTime,
		}, nil
	}
	return nil, &fs.PathError{Op: "open", Path: name, Err: fs.ErrNotExist}
}

type memFile struct {
	name    string
	data    []byte
	offset  int64
	modTime time.Time
}

func (f *memFile) Stat() (fs.FileInfo, error) {
	return memFileInfo{name: f.name, size: int64(len(f.data)), mode: 0o444, modTime: f.modTime}, nil
}

func (f *memFile) Read(p []byte) (int, error) {
	if f.offset >= int64(len(f.data)) {
		return 0, io.EOF
	}
	n := copy(p, f.data[f.offset:])
	f.offset += int64(n)
	return n, nil
}

func (f *memFile) Seek(offset int64, whence int) (int64, error) {
	var next int64
	switch whence {
	case io.SeekStart:
		next = offset
	case io.SeekCurrent:
		next = f.offset + offset
	case io.SeekEnd:
		next = int64(len(f.data)) + offset
	default:
		return 0, fs.ErrInvalid
	}
	if next < 0 {
		return 0, fs.ErrInvalid
	}
	f.offset = next
	return next, nil
}

func (f *memFile) Close() error { return nil }

type memDir struct {
	fs       *memFS
	dirPath  string
	name     string
	children []string
	offset   int
	modTime  time.Time
}

func (d *memDir) Stat() (fs.FileInfo, error) {
	return memFileInfo{name: d.name, mode: fs.ModeDir | 0o555, modTime: d.modTime}, nil
}

func (d *memDir) Read([]byte) (int, error) {
	return 0, &fs.PathError{Op: "read", Path: d.dirPath, Err: fs.ErrInvalid}
}

func (d *memDir) Close() error { return nil }

func (d *memDir) ReadDir(n int) ([]fs.DirEntry, error) {
	total := len(d.children) - d.offset
	if n > 0 && total == 0 {
		return nil, io.EOF
	}
	if n <= 0 || n > total {
		n = total
	}
	entries := make([]fs.DirEntry, 0, n)
	for i := 0; i < n; i++ {
		child := d.children[d.offset]
		d.offset++
		fullPath := child
		if d.dirPath != "." {
			fullPath = d.dirPath + "/" + child
		}
		if data, isFile := d.fs.files[fullPath]; isFile {
			entries = append(entries, fs.FileInfoToDirEntry(memFileInfo{
				name:    child,
				size:    int64(len(data)),
				mode:    0o444,
				modTime: d.modTime,
			}))
		} else {
			entries = append(entries, fs.FileInfoToDirEntry(memFileInfo{
				name:    child,
				mode:    fs.ModeDir | 0o555,
				modTime: d.modTime,
			}))
		}
	}
	return entries, nil
}

type memFileInfo struct {
	name    string
	size    int64
	mode    fs.FileMode
	modTime time.Time
}

func (i memFileInfo) Name() string       { return i.name }
func (i memFileInfo) Size() int64        { return i.size }
func (i memFileInfo) Mode() fs.FileMode  { return i.mode }
func (i memFileInfo) ModTime() time.Time { return i.modTime }
func (i memFileInfo) IsDir() bool        { return i.mode.IsDir() }
func (i memFileInfo) Sys() any           { return nil }

var (
	errPayloadTooLarge = errors.New("payload exceeds limit")
	errWasmAborted     = errors.New("aborted")
)

func decodeBase64Bounded(encoded string, maxBytes int) ([]byte, error) {
	if encoded == "" {
		return nil, nil
	}
	if maxBytes < 0 {
		return nil, errPayloadTooLarge
	}
	// Quick upper-bound check before allocating the decode buffer.
	// Standard base64 encodes 3 bytes into 4 chars (at most 2 padding bytes).
	minDecoded := (len(encoded) / 4) * 3
	if len(encoded)%4 != 0 {
		return nil, errProtocol
	}
	if minDecoded-2 > maxBytes {
		return nil, errPayloadTooLarge
	}
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, errProtocol
	}
	if len(decoded) > maxBytes {
		return nil, errPayloadTooLarge
	}
	return decoded, nil
}

func wasmValueTypeName(t api.ValueType) (string, bool) {
	switch t {
	case api.ValueTypeI32:
		return "i32", true
	case api.ValueTypeI64:
		return "i64", true
	case api.ValueTypeF32:
		return "f32", true
	case api.ValueTypeF64:
		return "f64", true
	default:
		return "", false
	}
}

func encodeWasmFunctionArgs(paramTypes []api.ValueType, args []wasmValueWire) ([]uint64, *failure) {
	if len(paramTypes) != len(args) {
		return nil, &failure{
			Code:    "RUN_WASM_INVALID_ARGUMENTS",
			Name:    "TypeError",
			Message: fmt.Sprintf("Exported function expects %d argument(s), got %d.", len(paramTypes), len(args)),
		}
	}
	out := make([]uint64, len(args))
	for i, pt := range paramTypes {
		wantType, ok := wasmValueTypeName(pt)
		if !ok {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: fmt.Sprintf("Exported function parameter %d uses unsupported WebAssembly value type %s.", i, api.ValueTypeName(pt)),
			}
		}
		if len(args[i].Bits) != 16 {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: fmt.Sprintf("Exported function argument %d has invalid encoded bits.", i),
			}
		}
		bits, err := strconv.ParseUint(args[i].Bits, 16, 64)
		if err != nil {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: fmt.Sprintf("Exported function argument %d has invalid encoded bits.", i),
			}
		}
		if args[i].Type == "number" {
			f := math.Float64frombits(bits)
			switch wantType {
			case "i32":
				if math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f || f < -2147483648 || f > 4294967295 {
					return nil, &failure{
						Code:    "RUN_WASM_INVALID_ARGUMENTS",
						Name:    "TypeError",
						Message: fmt.Sprintf("Exported function argument %d must be a 32-bit integer for i32 parameter.", i),
					}
				}
				out[i] = uint64(uint32(int64(f)))
			case "f32":
				out[i] = uint64(math.Float32bits(float32(f)))
			case "f64":
				out[i] = bits
			case "i64":
				return nil, &failure{
					Code:    "RUN_WASM_INVALID_ARGUMENTS",
					Name:    "TypeError",
					Message: fmt.Sprintf("Exported function argument %d must be a bigint for i64 parameter.", i),
				}
			}
			continue
		}
		if args[i].Type != wantType {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: fmt.Sprintf("Exported function argument %d must have type %s, got %q.", i, wantType, args[i].Type),
			}
		}
		if (wantType == "i32" || wantType == "f32") && (bits>>32) != 0 {
			return nil, &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: fmt.Sprintf("Exported function argument %d exceeds 32-bit value width.", i),
			}
		}
		out[i] = bits
	}
	return out, nil
}

func encodeWasmFunctionResults(resultTypes []api.ValueType, results []uint64) ([]wasmValueWire, *failure) {
	if len(resultTypes) != len(results) {
		return nil, protocol()
	}
	out := make([]wasmValueWire, len(results))
	for i, rt := range resultTypes {
		typeName, ok := wasmValueTypeName(rt)
		if !ok {
			return nil, &failure{
				Code:    "RUN_WASM_EXPORT_ERROR",
				Name:    "RunError",
				Message: fmt.Sprintf("Exported function result %d uses unsupported WebAssembly value type %s.", i, api.ValueTypeName(rt)),
			}
		}
		bits := results[i]
		if typeName == "i32" || typeName == "f32" {
			bits &= 0xffffffff
		}
		out[i] = wasmValueWire{
			Type: typeName,
			Bits: fmt.Sprintf("%016x", bits),
		}
	}
	return out, nil
}

func sanitizeWasmErrorMessage(err error) string {
	if err == nil {
		return "WebAssembly execution failed."
	}
	raw := err.Error()
	// Strip Go stack/wasm trace noise beyond the primary diagnostic line if excessive,
	// and remove control characters that could confuse log/terminal consumers.
	var b strings.Builder
	b.Grow(min(len(raw), maxWasmErrMessage))
	for _, r := range raw {
		if b.Len() >= maxWasmErrMessage {
			break
		}
		if r == '\n' || r == '\t' {
			b.WriteByte(' ')
		} else if r >= 0x20 && r != 0x7f {
			b.WriteRune(r)
		}
	}
	msg := strings.TrimSpace(b.String())
	if msg == "" {
		return "WebAssembly execution failed."
	}
	return msg
}

func wasmMemoryLimitPages(memoryLimitBytes int) uint32 {
	pages := (uint64(memoryLimitBytes) + 65535) / 65536
	if pages < 1 {
		return 1
	}
	if pages > 65536 {
		return 65536
	}
	return uint32(pages)
}

func readULEB32(data []byte, pos int) (uint32, int, bool) {
	var result uint32
	var shift uint
	for i := 0; i < 5; i++ {
		if pos >= len(data) {
			return 0, pos, false
		}
		b := data[pos]
		pos++
		if i == 4 && b >= 0x10 {
			return 0, pos, false
		}
		result |= uint32(b&0x7f) << shift
		if b&0x80 == 0 {
			return result, pos, true
		}
		shift += 7
	}
	return 0, pos, false
}

// validateWasmBinaryBudgets inspects WebAssembly binary section headers before
// CompileModule so adversarial modules cannot bypass linear-memory caps via
// oversized reference tables (e.g. `(table 100000000 funcref)`), unbounded
// `table.grow`, or pathological metadata counts.
func validateWasmBinaryBudgets(wasmBytes []byte, memoryLimitBytes int) (hasUnboundedTable bool, fail *failure) {
	if len(wasmBytes) < 8 || !bytes.Equal(wasmBytes[:8], []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}) {
		// Let wazero report the exact compile/header error.
		return false, nil
	}
	maxElems := uint64(memoryLimitBytes / 1024)
	if maxElems < 1024 {
		maxElems = 1024
	}
	if maxElems > maxWasmTableElements {
		maxElems = maxWasmTableElements
	}
	compileErr := func(msg string) (bool, *failure) {
		return false, &failure{
			Code:    "RUN_WASM_COMPILE_ERROR",
			Name:    "RunError",
			Message: msg,
		}
	}

	pos := 8
	var totalTables uint64
	var totalTableMin uint64
	var totalTableMax uint64
	for pos < len(wasmBytes) {
		secID := wasmBytes[pos]
		pos++
		secSize, nextPos, ok := readULEB32(wasmBytes, pos)
		if !ok || int64(nextPos)+int64(secSize) > int64(len(wasmBytes)) {
			// Truncated/malformed section: let wazero report the compile error.
			return hasUnboundedTable, nil
		}
		secEnd := nextPos + int(secSize)
		secPos := nextPos
		pos = secEnd

		switch secID {
		case 1: // Type section
			if count, _, ok := readULEB32(wasmBytes, secPos); ok && count > maxWasmTypes {
				return compileErr(fmt.Sprintf("WebAssembly type section count %d exceeds limit of %d.", count, maxWasmTypes))
			}
		case 3: // Function section
			if count, _, ok := readULEB32(wasmBytes, secPos); ok && count > maxWasmFunctions {
				return compileErr(fmt.Sprintf("WebAssembly function count %d exceeds limit of %d.", count, maxWasmFunctions))
			}
		case 4: // Table section
			count, cur, ok := readULEB32(wasmBytes, secPos)
			if !ok {
				return hasUnboundedTable, nil
			}
			totalTables += uint64(count)
			if totalTables > maxWasmTables {
				return compileErr(fmt.Sprintf("WebAssembly table count %d exceeds limit of %d.", totalTables, maxWasmTables))
			}
			for i := uint32(0); i < count; i++ {
				if cur+2 > secEnd {
					return hasUnboundedTable, nil
				}
				// elemType (funcref/externref) + limits flags
				flags := wasmBytes[cur+1]
				cur += 2
				minVal, nextCur, ok := readULEB32(wasmBytes, cur)
				if !ok || nextCur > secEnd {
					return hasUnboundedTable, nil
				}
				cur = nextCur
				totalTableMin += uint64(minVal)
				if uint64(minVal) > maxElems || totalTableMin > maxElems {
					return compileErr(fmt.Sprintf("WebAssembly table initial size exceeds limit of %d elements.", maxElems))
				}
				if flags&0x01 != 0 {
					maxVal, nextCur, ok := readULEB32(wasmBytes, cur)
					if !ok || nextCur > secEnd {
						return hasUnboundedTable, nil
					}
					cur = nextCur
					totalTableMax += uint64(maxVal)
					if uint64(maxVal) > maxElems || totalTableMax > maxElems {
						return compileErr(fmt.Sprintf("WebAssembly table maximum size exceeds limit of %d elements.", maxElems))
					}
				} else {
					hasUnboundedTable = true
				}
			}
		case 6: // Global section
			if count, _, ok := readULEB32(wasmBytes, secPos); ok && count > maxWasmGlobals {
				return compileErr(fmt.Sprintf("WebAssembly global count %d exceeds limit of %d.", count, maxWasmGlobals))
			}
		case 9: // Element section
			if count, _, ok := readULEB32(wasmBytes, secPos); ok && count > maxWasmElements {
				return compileErr(fmt.Sprintf("WebAssembly element segment count %d exceeds limit of %d.", count, maxWasmElements))
			}
		case 11: // Data section
			if count, _, ok := readULEB32(wasmBytes, secPos); ok && count > maxWasmDataSegments {
				return compileErr(fmt.Sprintf("WebAssembly data segment count %d exceeds limit of %d.", count, maxWasmDataSegments))
			}
		}
	}
	return hasUnboundedTable, nil
}

func sendWasmFrame(out io.Writer, invocationID, sentinel string, outSeq *int, kind string, msg fields) error {
	seq := *outSeq
	payload := fields{
		"type":         kind,
		"invocationId": invocationID,
		"sentinel":     sentinel,
		"frameSeq":     seq,
	}
	for k, v := range msg {
		payload[k] = v
	}
	b := encode(payload)
	if len(b) > maxFrame {
		return errProtocol
	}
	*outSeq = seq + 1
	if err := binary.Write(out, binary.BigEndian, uint32(len(b))); err != nil {
		return err
	}
	_, err := out.Write(b)
	return err
}

func readWasmCancelLoop(r io.Reader, invocationID, sentinel string, cancel context.CancelCauseFunc) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		cancel(errWasmAborted)
		return
	}
	n := binary.BigEndian.Uint32(hdr[:])
	if n == 0 || n > maxFrame {
		cancel(errProtocol)
		return
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		cancel(errWasmAborted)
		return
	}
	var m response
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := m.decode(dec); err != nil {
		cancel(errProtocol)
		return
	}
	if _, err := dec.Token(); err != io.EOF {
		cancel(errProtocol)
		return
	}
	if m.Type != "cancel" || m.InvocationID != invocationID || m.Sentinel != sentinel || m.FrameSeq != 2 {
		cancel(errProtocol)
		return
	}
	cancel(errWasmAborted)
}

func validateWasmRunMessage(m *wasmRunMessage) error {
	if m.Type != "wasm-run" || m.InvocationID == "" || len(m.InvocationID) > 512 ||
		!isWireSentinel(m.Sentinel) || m.FrameSeq != 1 {
		return errProtocol
	}
	if len(m.Args) > maxWasmArgsCount || len(m.Env) > maxWasmEnvCount || len(m.Files) > maxWasmFilesCount {
		return errProtocol
	}
	o := m.Options
	for _, limit := range []int{
		o.TimeoutMs, o.MemoryLimitBytes, o.MaxModuleBytes,
		o.MaxStdoutBytes, o.MaxStderrBytes, o.MaxStdinBytes, o.MaxFileBytes,
	} {
		if limit <= 0 || limit > 2147483647 {
			return errProtocol
		}
	}
	if o.MaxStdoutBytes > maxWasmOutputLimit || o.MaxStderrBytes > maxWasmOutputLimit {
		return errProtocol
	}
	if m.Determinism != nil {
		if m.Determinism.DateNowMs != nil && (*m.Determinism.DateNowMs < 0 || *m.Determinism.DateNowMs > maxWasiDateNowMs) {
			return errProtocol
		}
		if m.Determinism.RandomSeed != "" {
			if len(m.Determinism.RandomSeed) != 64 && len(m.Determinism.RandomSeed) != 32 {
				return errProtocol
			}
			if _, err := hex.DecodeString(m.Determinism.RandomSeed); err != nil {
				return errProtocol
			}
		}
	}
	return nil
}

type wasmExecutionOutcome struct {
	exitCode        int
	stdout          []byte
	stderr          []byte
	stdoutTruncated bool
	stderrTruncated bool
	values          []wasmValueWire
	problem         *failure
}

func classifyWasmCallError(ctx context.Context, timeoutMs int, err error) (int, *failure) {
	if err == nil {
		return 0, nil
	}
	if cause := context.Cause(ctx); cause != nil {
		switch cause {
		case errProtocol:
			return 0, protocol()
		case errWasmAborted:
			return 0, &failure{
				Code:    "RUN_ABORTED",
				Name:    "RunAbortedError",
				Message: "WebAssembly execution was aborted.",
			}
		}
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return 0, &failure{
			Code:    "RUN_TIMEOUT",
			Name:    "RunTimeoutError",
			Message: fmt.Sprintf("WebAssembly execution timed out after %dms.", timeoutMs),
			Details: fields{"timeoutMs": timeoutMs},
		}
	}
	var exitErr *sys.ExitError
	if errors.As(err, &exitErr) {
		return int(exitErr.ExitCode()), nil
	}
	return 0, &failure{
		Code:    "RUN_WASM_TRAP",
		Name:    "RunError",
		Message: sanitizeWasmErrorMessage(err),
	}
}

func executeWasmModule(ctx context.Context, m *wasmRunMessage) wasmExecutionOutcome {
	o := m.Options
	if m.ExportName == "" && len(m.FunctionArgs) > 0 {
		return wasmExecutionOutcome{
			problem: &failure{
				Code:    "RUN_WASM_INVALID_ARGUMENTS",
				Name:    "TypeError",
				Message: "functionArgs requires exportName to be specified.",
			},
		}
	}

	wasmBytes, err := decodeBase64Bounded(m.WasmBase64, o.MaxModuleBytes)
	if err != nil {
		if errors.Is(err, errPayloadTooLarge) {
			return wasmExecutionOutcome{
				problem: &failure{
					Code:    "RUN_SOURCE_TOO_LARGE",
					Name:    "RunSourceTooLargeError",
					Message: fmt.Sprintf("WebAssembly module exceeds maximum size of %d bytes.", o.MaxModuleBytes),
					Details: fields{"bytes": base64.StdEncoding.DecodedLen(len(m.WasmBase64)), "maxBytes": o.MaxModuleBytes},
				},
			}
		}
		return wasmExecutionOutcome{problem: protocol()}
	}
	if len(wasmBytes) == 0 {
		return wasmExecutionOutcome{
			problem: &failure{
				Code:    "RUN_WASM_COMPILE_ERROR",
				Name:    "RunError",
				Message: "WebAssembly module is empty.",
			},
		}
	}

	stdinBytes, err := decodeBase64Bounded(m.StdinBase64, o.MaxStdinBytes)
	if err != nil {
		if errors.Is(err, errPayloadTooLarge) {
			return wasmExecutionOutcome{
				problem: &failure{
					Code:    "RUN_SOURCE_TOO_LARGE",
					Name:    "RunSourceTooLargeError",
					Message: fmt.Sprintf("WebAssembly stdin exceeds maximum size of %d bytes.", o.MaxStdinBytes),
					Details: fields{"bytes": base64.StdEncoding.DecodedLen(len(m.StdinBase64)), "maxBytes": o.MaxStdinBytes},
				},
			}
		}
		return wasmExecutionOutcome{problem: protocol()}
	}

	modTime := time.Unix(0, 0).UTC()
	if m.Determinism != nil && m.Determinism.DateNowMs != nil {
		modTime = time.UnixMilli(*m.Determinism.DateNowMs).UTC()
	}

	var virtualFS *memFS
	if len(m.Files) > 0 {
		var fsFail *failure
		virtualFS, fsFail = buildMemFS(m.Files, o.MaxFileBytes, modTime)
		if fsFail != nil {
			return wasmExecutionOutcome{problem: fsFail}
		}
	}

	hasUnboundedTable, budgetFail := validateWasmBinaryBudgets(wasmBytes, o.MemoryLimitBytes)
	if budgetFail != nil {
		return wasmExecutionOutcome{problem: budgetFail}
	}

	features := api.CoreFeaturesV2
	if hasUnboundedTable {
		// Disable reference-types (which gates table.grow) when any table omits an
		// explicit upper bound so tables can never grow past the validated ceiling.
		features = features.SetEnabled(api.CoreFeatureReferenceTypes, false)
	}

	// Interpreter engine: zero JIT, zero PROT_EXEC, sub-millisecond compile,
	// deterministic context cancellation on every call and loop backedge.
	rCfg := wazero.NewRuntimeConfigInterpreter().
		WithCoreFeatures(features).
		WithMemoryLimitPages(wasmMemoryLimitPages(o.MemoryLimitBytes)).
		WithCloseOnContextDone(true).
		WithDebugInfoEnabled(false)
	rt := wazero.NewRuntimeWithConfig(ctx, rCfg)
	defer func() {
		_ = rt.Close(context.Background())
	}()

	if _, err := wasi_snapshot_preview1.Instantiate(ctx, rt); err != nil {
		_, problem := classifyWasmCallError(ctx, o.TimeoutMs, err)
		return wasmExecutionOutcome{problem: problem}
	}

	compiled, err := rt.CompileModule(ctx, wasmBytes)
	if err != nil {
		if ctx.Err() != nil {
			_, problem := classifyWasmCallError(ctx, o.TimeoutMs, err)
			return wasmExecutionOutcome{problem: problem}
		}
		return wasmExecutionOutcome{
			problem: &failure{
				Code:    "RUN_WASM_COMPILE_ERROR",
				Name:    "RunError",
				Message: sanitizeWasmErrorMessage(err),
			},
		}
	}

	exports := compiled.ExportedFunctions()
	if m.ExportName == "" {
		if _, hasStart := exports["_start"]; !hasStart {
			return wasmExecutionOutcome{
				problem: &failure{
					Code:    "RUN_WASM_EXPORT_ERROR",
					Name:    "RunError",
					Message: "WebAssembly module does not export '_start'; pass exportName to call a specific exported function.",
				},
			}
		}
	} else {
		fnDef, ok := exports[m.ExportName]
		if !ok {
			return wasmExecutionOutcome{
				problem: &failure{
					Code:    "RUN_WASM_EXPORT_ERROR",
					Name:    "RunError",
					Message: fmt.Sprintf("WebAssembly module does not export function %q.", m.ExportName),
				},
			}
		}
		if _, fail := encodeWasmFunctionArgs(fnDef.ParamTypes(), m.FunctionArgs); fail != nil {
			return wasmExecutionOutcome{problem: fail}
		}
	}

	stdoutBuf := &cappedBuffer{limit: o.MaxStdoutBytes}
	stderrBuf := &cappedBuffer{limit: o.MaxStderrBytes}

	modCfg := wazero.NewModuleConfig().
		WithName("guest").
		WithStdin(bytes.NewReader(stdinBytes)).
		WithStdout(stdoutBuf).
		WithStderr(stderrBuf).
		WithArgs(m.Args...).
		WithNanosleep(func(ns int64) {
			if ns <= 0 {
				return
			}
			timer := time.NewTimer(time.Duration(ns))
			defer timer.Stop()
			select {
			case <-timer.C:
			case <-ctx.Done():
			}
		}).
		WithOsyield(func() {})

	// Deterministic vs real isolated clocks and randomness.
	if m.Determinism != nil && m.Determinism.DateNowMs != nil {
		fixedMs := *m.Determinism.DateNowMs
		fixedSec := fixedMs / 1000
		fixedNsec := int32((fixedMs % 1000) * 1_000_000)
		modCfg = modCfg.
			WithWalltime(func() (int64, int32) {
				return fixedSec, fixedNsec
			}, sys.ClockResolution(time.Millisecond.Nanoseconds())).
			WithNanotime(func() int64 {
				return 0
			}, sys.ClockResolution(time.Millisecond.Nanoseconds()))
	} else {
		startTime := time.Now()
		modCfg = modCfg.
			WithSysWalltime().
			WithNanotime(func() int64 {
				return time.Since(startTime).Nanoseconds()
			}, sys.ClockResolution(time.Microsecond.Nanoseconds()))
	}

	if m.Determinism != nil && m.Determinism.RandomSeed != "" {
		seedBytes, _ := hex.DecodeString(m.Determinism.RandomSeed)
		modCfg = modCfg.WithRandSource(newDeterministicRandReader(seedBytes))
	} else {
		modCfg = modCfg.WithRandSource(rand.Reader)
	}

	if len(m.Env) > 0 {
		keys := make([]string, 0, len(m.Env))
		for k := range m.Env {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			modCfg = modCfg.WithEnv(k, m.Env[k])
		}
	}

	if virtualFS != nil {
		modCfg = modCfg.WithFSConfig(wazero.NewFSConfig().WithFSMount(virtualFS, "/"))
	}

	buildSuccessOutcome := func(exitCode int, values []wasmValueWire) wasmExecutionOutcome {
		stdout, stdoutTrunc := stdoutBuf.snapshot()
		stderr, stderrTrunc := stderrBuf.snapshot()
		return wasmExecutionOutcome{
			exitCode:        exitCode,
			stdout:          stdout,
			stderr:          stderr,
			stdoutTruncated: stdoutTrunc,
			stderrTruncated: stderrTrunc,
			values:          values,
		}
	}

	if m.ExportName == "" {
		// WASI Command mode: execute _start automatically on instantiation.
		modCfg = modCfg.WithStartFunctions("_start")
		_, err = rt.InstantiateModule(ctx, compiled, modCfg)
		exitCode, problem := classifyWasmCallError(ctx, o.TimeoutMs, err)
		if problem != nil {
			return wasmExecutionOutcome{problem: problem}
		}
		return buildSuccessOutcome(exitCode, nil)
	}

	// Reactor / Library mode: instantiate without _start, run _initialize if
	// exported, then invoke exportName with validated typed arguments.
	modCfg = modCfg.WithStartFunctions()
	mod, err := rt.InstantiateModule(ctx, compiled, modCfg)
	if err != nil {
		exitCode, problem := classifyWasmCallError(ctx, o.TimeoutMs, err)
		if problem != nil {
			return wasmExecutionOutcome{problem: problem}
		}
		return buildSuccessOutcome(exitCode, nil)
	}

	if m.ExportName != "_initialize" {
		if initFn := mod.ExportedFunction("_initialize"); initFn != nil {
			if _, err := initFn.Call(ctx); err != nil {
				exitCode, problem := classifyWasmCallError(ctx, o.TimeoutMs, err)
				if problem != nil {
					return wasmExecutionOutcome{problem: problem}
				}
				return buildSuccessOutcome(exitCode, nil)
			}
		}
	}

	fn := mod.ExportedFunction(m.ExportName)
	if fn == nil {
		return wasmExecutionOutcome{
			problem: &failure{
				Code:    "RUN_WASM_EXPORT_ERROR",
				Name:    "RunError",
				Message: fmt.Sprintf("WebAssembly module does not export function %q.", m.ExportName),
			},
		}
	}
	encodedArgs, fail := encodeWasmFunctionArgs(fn.Definition().ParamTypes(), m.FunctionArgs)
	if fail != nil {
		return wasmExecutionOutcome{problem: fail}
	}

	rawResults, err := fn.Call(ctx, encodedArgs...)
	if err != nil {
		exitCode, problem := classifyWasmCallError(ctx, o.TimeoutMs, err)
		if problem != nil {
			return wasmExecutionOutcome{problem: problem}
		}
		return buildSuccessOutcome(exitCode, nil)
	}
	wireValues, fail := encodeWasmFunctionResults(fn.Definition().ResultTypes(), rawResults)
	if fail != nil {
		return wasmExecutionOutcome{problem: fail}
	}
	return buildSuccessOutcome(0, wireValues)
}

func serveWasm(r io.Reader, out io.Writer, cfg serveConfig) error {
	if cfg.enforceOneShot {
		guard := cfg.oneShotGuard
		if guard == nil {
			guard = &processServed
		}
		if !guard.CompareAndSwap(false, true) {
			return errProtocol
		}
	}

	var m wasmRunMessage
	if err := frame(r, &m); err != nil {
		return err
	}
	if err := validateWasmRunMessage(&m); err != nil {
		return err
	}

	outSeq := 1
	// Bound Go heap and OS data-segment memory before decoding or compiling any
	// untrusted WebAssembly bytes, then lock down OS sandboxing (Linux seccomp
	// + W^X, macOS PT_DENY_ATTACH + rlimits, Windows ACG W^X).
	if err := applyWasmProcessMemoryLimit(m.Options.MemoryLimitBytes, cfg.sandboxed); err != nil {
		problem := &failure{
			Code:    "RUN_ERROR",
			Name:    "RunError",
			Message: "Sandbox memory limit failed: " + err.Error(),
		}
		if sendErr := sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "wasm-result", fields{
			"success": false,
			"error":   problem,
		}); sendErr != nil {
			return sendErr
		}
		return sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "ready", nil)
	}
	if cfg.sandboxed {
		if err := hardenProcess(); err != nil {
			problem := &failure{
				Code:    "RUN_ERROR",
				Name:    "RunError",
				Message: "Sandbox hardening failed: " + err.Error(),
			}
			if sendErr := sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "wasm-result", fields{
				"success": false,
				"error":   problem,
			}); sendErr != nil {
				return sendErr
			}
			return sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "ready", nil)
		}
	}

	if err := sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "started", nil); err != nil {
		return err
	}

	ctx, stop := context.WithTimeout(context.Background(), time.Duration(m.Options.TimeoutMs)*time.Millisecond)
	defer stop()
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)

	go readWasmCancelLoop(r, m.InvocationID, m.Sentinel, cancel)

	outcome := executeWasmModule(ctx, &m)
	if context.Cause(ctx) == errProtocol {
		outcome.problem = protocol()
	}

	if outcome.problem != nil {
		if len(encode(outcome.problem)) > 64<<10 {
			outcome.problem.Stack = ""
			outcome.problem.Details = nil
		}
		if err := sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "wasm-result", fields{
			"success": false,
			"error":   outcome.problem,
		}); err != nil {
			return err
		}
	} else {
		values := outcome.values
		if values == nil {
			values = []wasmValueWire{}
		}
		if err := sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "wasm-result", fields{
			"success":         true,
			"exitCode":        outcome.exitCode,
			"stdoutBase64":    base64.StdEncoding.EncodeToString(outcome.stdout),
			"stderrBase64":    base64.StdEncoding.EncodeToString(outcome.stderr),
			"stdoutTruncated": outcome.stdoutTruncated,
			"stderrTruncated": outcome.stderrTruncated,
			"values":          values,
		}); err != nil {
			return err
		}
	}
	return sendWasmFrame(out, m.InvocationID, m.Sentinel, &outSeq, "ready", nil)
}
