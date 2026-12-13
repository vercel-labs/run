package main

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// JS strings are sequences of UTF-16 code units. QuickJS uses WTF-8 for lone
// surrogates in Wasm memory, but the wire must remain valid UTF-8 JSON.
type jsString string

func (s *jsString) UnmarshalJSON(raw []byte) error {
	var text string
	if err := json.Unmarshal(raw, &text); err != nil {
		return err
	}
	*s = jsString(text)
	if !strings.ContainsRune(text, utf8.RuneError) || !bytes.Contains(raw, []byte(`\u`)) {
		return nil
	}

	// encoding/json validated all escapes and decoded paired surrogates. Repair
	// only the lone ones: U+FFFD and a WTF-8 surrogate both occupy three bytes.
	decoded := []byte(text)
	for i, pos := 1, 0; i < len(raw)-1; {
		if raw[i] != '\\' {
			i++
			pos++
			continue
		}
		if raw[i+1] != 'u' {
			i += 2
			pos++
			continue
		}
		unit, _ := strconv.ParseUint(string(raw[i+2:i+6]), 16, 16)
		i += 6
		if !utf16.IsSurrogate(rune(unit)) {
			pos += utf8.RuneLen(rune(unit))
			continue
		}
		if unit < 0xdc00 && i+6 <= len(raw) && raw[i] == '\\' && raw[i+1] == 'u' {
			low, _ := strconv.ParseUint(string(raw[i+2:i+6]), 16, 16)
			if low >= 0xdc00 && low <= 0xdfff {
				i += 6
				pos += 4
				continue
			}
		}
		decoded[pos] = 0xed
		decoded[pos+1] = 0x80 | byte(unit>>6)&0x3f
		decoded[pos+2] = 0x80 | byte(unit)&0x3f
		pos += 3
	}
	*s = jsString(decoded)
	return nil
}

// ED A0 80 through ED BF BF encode U+D800 through U+DFFF in WTF-8.
func startsWithSurrogate(text string) bool {
	return len(text) >= 3 && text[0] == 0xed && text[1]&0xe0 == 0xa0 && text[2]&0xc0 == 0x80
}

// Preserve the exact serialized payload (including replay ledger inputJson),
// escaping lone code units only in the outer transport string.
func wireString(text string) any {
	if utf8.ValidString(text) {
		return text
	}
	var b bytes.Buffer
	b.WriteByte('"')
	writeSpan := func(span string) {
		if span != "" {
			quoted := encode(span)
			b.Write(quoted[1 : len(quoted)-1])
		}
	}
	start := 0
	for i := 0; i+2 < len(text); i++ {
		if !startsWithSurrogate(text[i:]) {
			continue
		}
		writeSpan(text[start:i])
		unit := 0xd000 | uint64(text[i+1]&0x3f)<<6 | uint64(text[i+2]&0x3f)
		b.WriteString(`\u`)
		b.WriteString(strconv.FormatUint(unit, 16))
		i += 2
		start = i + 1
	}
	writeSpan(text[start:])
	b.WriteByte('"')
	return json.RawMessage(b.Bytes())
}
