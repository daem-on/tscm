package macro

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"tscm-mapper/internal/protocol"
)

func TestInlinesSimpleExpressionMacroBlocks(t *testing.T) {
	source := "const sum = @{ 1 + 2 };"
	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{})

	if result.Extension != ".ts" {
		t.Fatalf("Extension = %q, want .ts", result.Extension)
	}
	if result.Text != "const sum = 3;" {
		t.Fatalf("Text = %q, want %q", result.Text, "const sum = 3;")
	}
	if len(result.Diagnostics) != 0 {
		t.Fatalf("Diagnostics = %+v, want empty", result.Diagnostics)
	}
	wantMappings := []protocol.SpanMapping{
		{VirtualStart: 0, VirtualLength: 12, OriginalStart: 0, OriginalLength: 12, Kind: protocol.SpanMapKindVerbatim},
		{VirtualStart: 12, VirtualLength: 1, OriginalStart: 12, OriginalLength: 10, Kind: protocol.SpanMapKindAtom},
		{VirtualStart: 13, VirtualLength: 1, OriginalStart: 22, OriginalLength: 1, Kind: protocol.SpanMapKindVerbatim},
	}
	if !reflect.DeepEqual(result.Mappings, wantMappings) {
		t.Fatalf("Mappings = %+v, want %+v", result.Mappings, wantMappings)
	}
}

func TestSupportsObjectsArraysStringsBigintsAndSpecialNumbers(t *testing.T) {
	source := strings.Join([]string{
		"const obj = @{ { a: 1, b: 'hi', 'k-2': true } };",
		"const arr = @{ [1, 2, 3].map(n => n * 10) };",
		"const big = @{ 42n };",
		"const special = @{ [NaN, Infinity, -Infinity, -0, null, undefined] };",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		`const obj = { a: 1, b: "hi", "k-2": true };`,
		"const arr = [10, 20, 30];",
		"const big = 42n;",
		"const special = [NaN, Infinity, -Infinity, -0, null, undefined];",
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}
}

func TestSupportsMultiStatementBlocksWithReturn(t *testing.T) {
	source := strings.Join([]string{
		"const primes = @{",
		"  const out = [];",
		"  for (let n = 2; out.length < 5; n++) {",
		"    let prime = true;",
		"    for (let d = 2; d * d <= n; d++) {",
		"      if (n % d === 0) { prime = false; break; }",
		"    }",
		"    if (prime) out.push(n);",
		"  }",
		"  return out;",
		"};",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}
	if result.Text != "const primes = [2, 3, 5, 7, 11];" {
		t.Fatalf("Text = %q", result.Text)
	}
}

func TestPersistsCompileTimeDefinitionsAcrossBlocks(t *testing.T) {
	source := strings.Join([]string{
		"@{",
		"  const ROUTES = ['home', 'about', 'contact'];",
		"  function toLabel(name) {",
		"    return name[0].toUpperCase() + name.slice(1);",
		"  }",
		"}",
		"type Route = @{ raw(ROUTES.map(r => JSON.stringify(r)).join(' | ')) };",
		"const labels = @{ Object.fromEntries(ROUTES.map(r => [r, toLabel(r)])) };",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		"",
		`type Route = "home" | "about" | "contact";`,
		`const labels = { home: "Home", about: "About", contact: "Contact" };`,
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}
}

func TestSupportsRawIdentAndQuoteHelpers(t *testing.T) {
	source := strings.Join([]string{
		"@{",
		"  const fields = [['id', 'number'], ['name', 'string']];",
		"}",
		"interface @{ ident('User' + 'Record') } {",
		"  @{ raw(fields.map(([k, t]) => `readonly ${k}: ${t};`).join(' ')) }",
		"}",
		"const tag = @{ raw(quote('v1')) };",
		"const html = @{ '<div>&</div>' };",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		"",
		"interface UserRecord {",
		"  readonly id: number; readonly name: string;",
		"}",
		`const tag = "v1";`,
		`const html = "<div>&</div>";`,
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}
}

func TestIgnoresStringsCommentsRegexesButExpandsInsideTemplates(t *testing.T) {
	source := strings.Join([]string{
		"// @{ throw new Error('comment'); }",
		"/* @{ throw new Error('block comment'); } */",
		`const s1 = "@{ 1 + 2 }";`,
		"const s2 = '@{ 1 + 2 }';",
		"const re = /@{ 1 + 2 }/;",
		"const tpl = `literal @{ 1 + 2 } vs expr ${@{ 1 + 2 }}`;",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		"// @{ throw new Error('comment'); }",
		"/* @{ throw new Error('block comment'); } */",
		`const s1 = "@{ 1 + 2 }";`,
		"const s2 = '@{ 1 + 2 }';",
		"const re = /@{ 1 + 2 }/;",
		"const tpl = `literal @{ 1 + 2 } vs expr ${3}`;",
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}
}

func TestLeavesTypeScriptDecoratorsIntact(t *testing.T) {
	source := strings.Join([]string{
		"function sealed(ctor: Function) {}",
		"@sealed",
		"class Example {",
		"  value = @{ 6 * 7 };",
		"}",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		"function sealed(ctor: Function) {}",
		"@sealed",
		"class Example {",
		"  value = 42;",
		"}",
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}
}

func TestReadsExternalFilesRelativeToSourceFile(t *testing.T) {
	dir := t.TempDir()
	schemaPath := filepath.Join(dir, "schema.json")
	if err := os.WriteFile(schemaPath, []byte(`{"version":2,"roles":["admin","member"]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	source := strings.Join([]string{
		"@{ const schema = readJson('./schema.json'); }",
		"export const VERSION = @{ schema.version };",
		"export type Role = @{ raw(schema.roles.map(r => quote(r)).join(' | ')) };",
		"export const RAW_LEN = @{ readText('./schema.json').length };",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF16, protocol.TransformOptions{
		FileName: filepath.Join(dir, "model.tscm"),
	})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		"",
		"export const VERSION = 2;",
		`export type Role = "admin" | "member";`,
		"export const RAW_LEN = 40;",
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}
}

func TestReportsDiagnosticsForErrors(t *testing.T) {
	unterminated := Transform("const a = @{ 1 + 2;", protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(unterminated.Diagnostics) != 1 {
		t.Fatalf("expected 1 diagnostic, got %+v", unterminated.Diagnostics)
	}
	if unterminated.Diagnostics[0].Start != 10 || unterminated.Diagnostics[0].Length != 2 || unterminated.Diagnostics[0].Code != DiagnosticUnterminatedMacro {
		t.Fatalf("unexpected unterminated diagnostic: %+v", unterminated.Diagnostics[0])
	}

	runtimeErr := Transform(`const a = @{ throw new Error("boom"); };`, protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(runtimeErr.Diagnostics) != 1 {
		t.Fatalf("expected 1 diagnostic, got %+v", runtimeErr.Diagnostics)
	}
	if !strings.Contains(runtimeErr.Diagnostics[0].MessageText, "boom") || runtimeErr.Diagnostics[0].Code != DiagnosticMacroRuntimeError {
		t.Fatalf("unexpected runtime diagnostic: %+v", runtimeErr.Diagnostics[0])
	}
	if runtimeErr.Text != "const a = undefined;" {
		t.Fatalf("Text = %q", runtimeErr.Text)
	}

	syntaxErr := Transform("const a = @{ 1 + * 2 };", protocol.PositionEncodingUTF16, protocol.TransformOptions{})
	if len(syntaxErr.Diagnostics) != 1 {
		t.Fatalf("expected 1 diagnostic, got %+v", syntaxErr.Diagnostics)
	}
	if syntaxErr.Diagnostics[0].Code != DiagnosticMacroSyntaxError {
		t.Fatalf("unexpected syntax diagnostic: %+v", syntaxErr.Diagnostics[0])
	}
	if syntaxErr.Text != "const a = undefined;" {
		t.Fatalf("Text = %q", syntaxErr.Text)
	}
}

func TestComputesUTF8ByteOffsetsWithMultiByteCharacters(t *testing.T) {
	source := `const emoji = "😀"; const x = @{ 10 + 20 };`
	result := Transform(source, protocol.PositionEncodingUTF8, protocol.TransformOptions{})

	if result.Text != `const emoji = "😀"; const x = 30;` {
		t.Fatalf("Text = %q", result.Text)
	}

	macroStart := strings.Index(source, "@{")
	macroEnd := strings.Index(source, "};") + 1
	macroLen := macroEnd - macroStart

	wantMappings := []protocol.SpanMapping{
		{VirtualStart: 0, VirtualLength: macroStart, OriginalStart: 0, OriginalLength: macroStart, Kind: protocol.SpanMapKindVerbatim},
		{VirtualStart: macroStart, VirtualLength: 2, OriginalStart: macroStart, OriginalLength: macroLen, Kind: protocol.SpanMapKindAtom},
		{VirtualStart: macroStart + 2, VirtualLength: 1, OriginalStart: macroEnd, OriginalLength: 1, Kind: protocol.SpanMapKindVerbatim},
	}
	if !reflect.DeepEqual(result.Mappings, wantMappings) {
		t.Fatalf("Mappings = %+v, want %+v", result.Mappings, wantMappings)
	}
}

func TestSerializesBuiltinTypesAndRejectsUnsupportedValues(t *testing.T) {
	source := strings.Join([]string{
		"const d = @{ new Date('2026-01-02T03:04:05.000Z') };",
		"const badDate = @{ new Date(NaN) };",
		"const re = @{ /abc/gi };",
		"const set = @{ new Set([1, 'two']) };",
		"const map = @{ new Map([['k', 99]]) };",
		"const sym = @{ Symbol.for('my.sym') };",
		"@{ define('CUSTOM_VAL', 123); return; }",
		"const def = @{ CUSTOM_VAL };",
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF8, protocol.TransformOptions{})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		`const d = new Date("2026-01-02T03:04:05.000Z");`,
		"const badDate = new Date(NaN);",
		"const re = /abc/gi;",
		`const set = new Set([1, "two"]);`,
		`const map = new Map([["k", 99]]);`,
		`const sym = Symbol.for("my.sym");`,
		"",
		"const def = 123;",
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}

	circ := Transform("const c = @{ const a = {}; a.self = a; return a; };", protocol.PositionEncodingUTF8, protocol.TransformOptions{})
	if len(circ.Diagnostics) != 1 || circ.Diagnostics[0].Code != DiagnosticMacroSerializeError {
		t.Fatalf("expected serialize error for circular ref, got %+v", circ.Diagnostics)
	}

	fn := Transform("const f = @{ () => 1 };", protocol.PositionEncodingUTF8, protocol.TransformOptions{})
	if len(fn.Diagnostics) != 1 || fn.Diagnostics[0].Code != DiagnosticMacroSerializeError {
		t.Fatalf("expected serialize error for function, got %+v", fn.Diagnostics)
	}

	localSym := Transform("const s = @{ Symbol('local') };", protocol.PositionEncodingUTF8, protocol.TransformOptions{})
	if len(localSym.Diagnostics) != 1 || localSym.Diagnostics[0].Code != DiagnosticMacroSerializeError {
		t.Fatalf("expected serialize error for local symbol, got %+v", localSym.Diagnostics)
	}
}

func TestMetaAndWebHelpers(t *testing.T) {
	source := strings.Join([]string{
		`const opt = @{ meta.options.greeting };`,
		`const bytesLen = @{ new TextEncoder().encode("😀").length };`,
		`const decoded = @{ new TextDecoder().decode(new TextEncoder().encode("ok")) };`,
		`const host = @{ new URL("https://example.com/a?x=1").searchParams.get("x") };`,
		`const cloned = @{ structuredClone({ a: [1, 2] }).a[1] };`,
	}, "\n")

	result := Transform(source, protocol.PositionEncodingUTF8, protocol.TransformOptions{
		FileName: "/proj/src/test.tscm",
		Options:  map[string]any{"greeting": "hello"},
	})
	if len(result.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", result.Diagnostics)
	}

	want := strings.Join([]string{
		`const opt = "hello";`,
		"const bytesLen = 4;",
		`const decoded = "ok";`,
		`const host = "1";`,
		"const cloned = 2;",
	}, "\n")
	if result.Text != want {
		t.Fatalf("Text =\n%s\nwant:\n%s", result.Text, want)
	}
}
