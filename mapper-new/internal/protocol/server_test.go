package protocol_test

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"tscm-mapper/internal/macro"
	"tscm-mapper/internal/protocol"
)

var testContentLengthRe = regexp.MustCompile(`(?im)Content-Length:\s*(\d+)`)

func writeFramed(t *testing.T, w io.Writer, msg any) {
	t.Helper()
	payload, err := json.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintf(w, "Content-Length: %d\r\n\r\n", len(payload)); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(payload); err != nil {
		t.Fatal(err)
	}
}

func readFramed(t *testing.T, r *bufio.Reader) map[string]any {
	t.Helper()
	var header strings.Builder
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		header.WriteString(line)
		if line == "\r\n" {
			break
		}
	}
	match := testContentLengthRe.FindStringSubmatch(header.String())
	if match == nil {
		t.Fatalf("missing Content-Length in %q", header.String())
	}
	n, err := strconv.Atoi(match[1])
	if err != nil {
		t.Fatal(err)
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestServesTSCMContentMapperProtocol(t *testing.T) {
	inReader, inWriter := io.Pipe()
	outReader, outWriter := io.Pipe()

	server := protocol.NewServer(macro.Transform, false)
	done := make(chan error, 1)
	go func() {
		done <- server.Serve(inReader, outWriter)
		_ = outWriter.Close()
	}()

	br := bufio.NewReader(outReader)

	// 1. initialize
	writeFramed(t, inWriter, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"positionEncodings": []string{"utf-8"}},
	})
	initResp := readFramed(t, br)
	wantInit := map[string]any{
		"jsonrpc": "2.0",
		"id":      float64(1),
		"result": map[string]any{
			"positionEncoding": "utf-8",
			"diagnosticSource": "tscm",
		},
	}
	if !reflect.DeepEqual(initResp, wantInit) {
		t.Fatalf("initResp = %#v, want %#v", initResp, wantInit)
	}

	// 2. openProject
	writeFramed(t, inWriter, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "openProject",
		"params": map[string]any{
			"configFileName":  "/tmp/tsconfig.json",
			"projectHandle":   "project-1",
			"compilerOptions": map[string]any{},
		},
	})
	openResp := readFramed(t, br)
	if !reflect.DeepEqual(openResp, map[string]any{
		"jsonrpc": "2.0",
		"id":      float64(2),
		"result":  map[string]any{},
	}) {
		t.Fatalf("openResp = %#v", openResp)
	}

	// 3. transform
	content := "const label = \"😀\";\nconst sum: number = @{ console.log(\"ok\"); return 1 + 2; };\n"
	writeFramed(t, inWriter, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "transform",
		"params": map[string]any{
			"fileName":      "/tmp/index.tscm",
			"content":       content,
			"projectHandle": "project-1",
		},
	})
	tfResp := readFramed(t, br)
	resObj := tfResp["result"].(map[string]any)
	if resObj["text"] != "const label = \"😀\";\nconst sum: number = 3;\n" {
		t.Fatalf("transform text = %q", resObj["text"])
	}
	if resObj["extension"] != ".ts" {
		t.Fatalf("extension = %v", resObj["extension"])
	}
	if _, hasDiags := resObj["diagnostics"]; hasDiags {
		t.Fatalf("expected no diagnostics, got %v", resObj["diagnostics"])
	}

	macroStart := strings.Index(content, "@{")
	macroEnd := strings.Index(content, "};") + 1
	wantMappings := []any{
		[]any{float64(0), float64(macroStart), float64(0), float64(macroStart), float64(protocol.SpanMapKindVerbatim)},
		[]any{float64(macroStart), float64(1), float64(macroStart), float64(macroEnd - macroStart), float64(protocol.SpanMapKindAtom)},
		[]any{float64(macroStart + 1), float64(2), float64(macroEnd), float64(2), float64(protocol.SpanMapKindVerbatim)},
	}
	if !reflect.DeepEqual(resObj["mappings"], wantMappings) {
		t.Fatalf("mappings = %#v, want %#v", resObj["mappings"], wantMappings)
	}

	// 4. closeProject
	writeFramed(t, inWriter, map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "closeProject",
		"params":  map[string]any{"projectHandle": "project-1"},
	})
	closeResp := readFramed(t, br)
	if !reflect.DeepEqual(closeResp, map[string]any{
		"jsonrpc": "2.0",
		"id":      float64(4),
		"result":  nil,
	}) {
		t.Fatalf("closeResp = %#v", closeResp)
	}

	_ = inWriter.Close()
	if err := <-done; err != nil {
		t.Fatalf("server exited with error: %v", err)
	}
}

func TestProtocolErrors(t *testing.T) {
	var in bytes.Buffer
	var out bytes.Buffer

	// Invalid JSON (-32700)
	badJSON := "{not json"
	_, _ = fmt.Fprintf(&in, "Content-Length: %d\r\n\r\n%s", len(badJSON), badJSON)

	// Invalid openProject params (-32602)
	writeFramed(t, &in, map[string]any{
		"jsonrpc": "2.0",
		"id":      "req-1",
		"method":  "openProject",
		"params":  map[string]any{"configFileName": "tsconfig.json"},
	})

	// Unknown method (-32601)
	writeFramed(t, &in, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "unknownMethod",
	})

	// Transform before initialize (-32603)
	writeFramed(t, &in, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "transform",
		"params": map[string]any{
			"fileName":      "a.tscm",
			"content":       "const x = 1;",
			"projectHandle": "p1",
		},
	})

	server := protocol.NewServer(macro.Transform, false)
	if err := server.Serve(&in, &out); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	br := bufio.NewReader(&out)
	codes := []int{
		protocol.ErrCodeParseError,
		protocol.ErrCodeInvalidParams,
		protocol.ErrCodeMethodNotFound,
		protocol.ErrCodeInternalError,
	}
	for i, wantCode := range codes {
		resp := readFramed(t, br)
		errObj, ok := resp["error"].(map[string]any)
		if !ok {
			t.Fatalf("case %d: expected error response, got %#v", i, resp)
		}
		if int(errObj["code"].(float64)) != wantCode {
			t.Fatalf("case %d: error code = %v, want %d", i, errObj["code"], wantCode)
		}
	}
}

func TestTransformWithSourceMapAndOmitMappingsAndConcurrency(t *testing.T) {
	inReader, inWriter := io.Pipe()
	outReader, outWriter := io.Pipe()

	server := protocol.NewServer(macro.Transform, false)
	done := make(chan error, 1)
	go func() {
		done <- server.Serve(inReader, outWriter)
		_ = outWriter.Close()
	}()

	br := bufio.NewReader(outReader)

	writeFramed(t, inWriter, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"positionEncodings": []string{"utf-8"}},
	})
	_ = readFramed(t, br)

	writeFramed(t, inWriter, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "openProject",
		"params": map[string]any{
			"configFileName":  "/tmp/tsconfig.json",
			"projectHandle":   "project-1",
			"compilerOptions": map[string]any{},
		},
	})
	_ = readFramed(t, br)

	// Send multiple transforms back-to-back without waiting between them.
	const count = 4
	go func() {
		for i := 0; i < count; i++ {
			writeFramed(t, inWriter, map[string]any{
				"jsonrpc": "2.0",
				"id":      100 + i,
				"method":  "transform",
				"params": map[string]any{
					"fileName":      fmt.Sprintf("/tmp/file%d.tscm", i),
					"content":       fmt.Sprintf("export const v = @{ %d + 1 };\n", i),
					"projectHandle": "project-1",
					"sourceMap":     true,
					"omitMappings":  true,
				},
			})
		}
		_ = inWriter.Close()
	}()

	seen := make(map[int]map[string]any)
	for i := 0; i < count; i++ {
		resp := readFramed(t, br)
		id := int(resp["id"].(float64))
		seen[id] = resp["result"].(map[string]any)
	}

	if err := <-done; err != nil {
		t.Fatalf("server exited with error: %v", err)
	}

	for i := 0; i < count; i++ {
		res, ok := seen[100+i]
		if !ok {
			t.Fatalf("missing response for id %d", 100+i)
		}
		wantText := fmt.Sprintf("export const v = %d;\n", i+1)
		if res["text"] != wantText {
			t.Fatalf("id %d: text = %q, want %q", 100+i, res["text"], wantText)
		}
		if _, hasMappings := res["mappings"]; hasMappings {
			t.Fatalf("id %d: expected mappings to be omitted", 100+i)
		}
		sm, ok := res["sourceMap"].(map[string]any)
		if !ok {
			t.Fatalf("id %d: expected sourceMap object, got %#v", 100+i, res["sourceMap"])
		}
		if int(sm["version"].(float64)) != 3 {
			t.Fatalf("id %d: sourceMap.version = %v, want 3", 100+i, sm["version"])
		}
	}
}
