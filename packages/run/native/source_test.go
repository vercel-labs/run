package main

import (
	"encoding/json"
	"testing"
	"unicode/utf8"
)

func TestConsoleSurrogateWithinBudget(t *testing.T) {
	m := request(`console.log('\ud800')`)
	m.Options.MaxConsoleOutputBytes = 4 // Three bytes plus the newline.
	s := start(t, m)
	var msg struct {
		Type, InvocationID, Sentinel, Stream string
		FrameSeq                             int
		Line                                 jsString
	}
	if err := frame(s.stdout, &msg); err != nil || msg.Type != "console" || msg.Line != "\xed\xa0\x80\n" ||
		msg.InvocationID != m.InvocationID || msg.Sentinel != m.Sentinel || msg.FrameSeq != s.inSeq || msg.Stream != "stdout" {
		t.Fatalf("console frame: got %+v, %v", msg, err)
	}
	s.inSeq++
	s.expect("result", fields{"success": true})
}

func TestJSStringWireRoundTrip(t *testing.T) {
	for raw, want := range map[string]string{
		`"\uD800"`:                         "\xed\xa0\x80",
		`"\udfff"`:                         "\xed\xbf\xbf",
		`"\ud83d\ude00\ud800\uFFFD"`:       "😀\xed\xa0\x80�",
		`"\\ud800\n\"é\u00e9\udc00\u0000"`: "\\ud800\n\"éé\xed\xb0\x80\x00",
		`"\ud800\ud800\udc00\udfff"`:       "\xed\xa0\x80\U00010000\xed\xbf\xbf",
	} {
		var decoded jsString
		if err := json.Unmarshal([]byte(raw), &decoded); err != nil || string(decoded) != want {
			t.Fatalf("decode %s: got %q, %v; want %q", raw, decoded, err, want)
		}
		wire := encode(wireString(want))
		available := maxFrame - (len(wire) - 2) // envelope includes both quotes
		if !stringFitsFrame(available, want) || stringFitsFrame(available+1, want) {
			t.Fatalf("frame preflight disagrees with wire length for %s", raw)
		}
		if !utf8.Valid(wire) || !json.Valid(wire) {
			t.Fatalf("invalid UTF-8 JSON: %q", wire)
		}
		var roundTrip jsString
		if err := json.Unmarshal(wire, &roundTrip); err != nil || roundTrip != decoded {
			t.Fatalf("round trip %s: got %q, %v; want %q", raw, roundTrip, err, decoded)
		}
	}
}
