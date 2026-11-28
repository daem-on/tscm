package macro

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/dop251/goja"
	"github.com/dop251/goja/parser"

	"tscm-mapper/internal/protocol"
	"tscm-mapper/internal/sourcemap"
	utf8conv "tscm-mapper/internal/utf8"
)

var statementStartPattern = regexp.MustCompile(
	`^(?:(?:async\s+)?function[\s*(]|class\b|(?:const|let|var|if|for|while|do|switch|try|throw|return|debugger)\b)`,
)

type evalOutcome struct {
	hasValue bool
	value    goja.Value
}

// Transform transforms a `.tscm` source file by scanning for `@{ ... }`
// compile-time macro blocks, executing them sequentially in a per-file Goja VM,
// and inlining their serialized results into the mapped TypeScript output.
func Transform(
	content string,
	positionEncoding protocol.PositionEncoding,
	opts protocol.TransformOptions,
) protocol.TransformResult {
	blocks, diagnostics := scanMacroBlocks(content)

	if len(blocks) == 0 {
		mappings := make([]protocol.SpanMapping, 0, 1)
		if len(content) > 0 {
			mappings = append(mappings, protocol.SpanMapping{
				VirtualStart:   0,
				VirtualLength:  len(content),
				OriginalStart:  0,
				OriginalLength: len(content),
				Kind:           protocol.SpanMapKindVerbatim,
			})
		}
		result := protocol.TransformResult{
			Text:        content,
			Extension:   ".ts",
			Mappings:    mappings,
			Diagnostics: diagnostics,
		}
		if opts.IncludeSourceMap {
			result.SourceMap = sourcemap.Generate(opts.FileName, content, result.Text, result.Mappings)
		}
		return finalizeEncoding(result, content, positionEncoding)
	}

	rt, rawCodeSym := createMacroRuntime(opts)
	var parts strings.Builder
	mappings := make([]protocol.SpanMapping, 0, len(blocks)*2+1)
	cursor := 0
	virtualCursor := 0

	timeoutStr := "100ms"
	if opts.Options != nil {
		if val, ok := opts.Options["timeout"]; ok {
			switch val := val.(type) {
			case string:
				timeoutStr = val
			}
		}
	}
	timeout, err := time.ParseDuration(timeoutStr)
	if err != nil {
		timeout = 100 * time.Millisecond
	}

	for _, block := range blocks {
		if block.start > cursor {
			verbatim := content[cursor:block.start]
			parts.WriteString(verbatim)
			mappings = append(mappings, protocol.SpanMapping{
				VirtualStart:   virtualCursor,
				VirtualLength:  len(verbatim),
				OriginalStart:  cursor,
				OriginalLength: len(verbatim),
				Kind:           protocol.SpanMapKindVerbatim,
			})
			virtualCursor += len(verbatim)
		}

		var emitted string
		outcome, err := evaluateMacroBlockWithTimeout(block.code, rt, opts.FileName, timeout)
		if err == nil && outcome.hasValue {
			emitted, err = serializeMacroValue(rt, rawCodeSym, outcome.value, make(map[*goja.Object]bool))
		}
		if err != nil {
			code, msg := classifyMacroError(rt, err)
			diagnostics = append(diagnostics, protocol.MapperDiagnostic{
				Code:        code,
				MessageText: msg,
				Start:       block.start,
				Length:      block.end - block.start,
			})
			emitted = "undefined"
		}

		if len(emitted) > 0 {
			parts.WriteString(emitted)
			mappings = append(mappings, protocol.SpanMapping{
				VirtualStart:   virtualCursor,
				VirtualLength:  len(emitted),
				OriginalStart:  block.start,
				OriginalLength: block.end - block.start,
				Kind:           protocol.SpanMapKindAtom,
			})
			virtualCursor += len(emitted)
		}

		cursor = block.end
	}

	if cursor < len(content) {
		tail := content[cursor:]
		parts.WriteString(tail)
		mappings = append(mappings, protocol.SpanMapping{
			VirtualStart:   virtualCursor,
			VirtualLength:  len(tail),
			OriginalStart:  cursor,
			OriginalLength: len(tail),
			Kind:           protocol.SpanMapKindVerbatim,
		})
	}

	result := protocol.TransformResult{
		Text:        parts.String(),
		Extension:   ".ts",
		Mappings:    mappings,
		Diagnostics: diagnostics,
	}
	if opts.IncludeSourceMap {
		result.SourceMap = sourcemap.Generate(opts.FileName, content, result.Text, result.Mappings)
	}
	return finalizeEncoding(result, content, positionEncoding)
}

func finalizeEncoding(
	result protocol.TransformResult,
	originalContent string,
	encoding protocol.PositionEncoding,
) protocol.TransformResult {
	if encoding != protocol.PositionEncodingUTF16 {
		return result
	}

	original := utf8conv.NewOffsetConverter(originalContent)
	virtual := utf8conv.NewOffsetConverter(result.Text)

	convertedMappings := make([]protocol.SpanMapping, len(result.Mappings))
	for i, m := range result.Mappings {
		convertedMappings[i] = protocol.SpanMapping{
			VirtualStart:   virtual.UTF16Offset(m.VirtualStart),
			VirtualLength:  virtual.UTF16Length(m.VirtualStart, m.VirtualLength),
			OriginalStart:  original.UTF16Offset(m.OriginalStart),
			OriginalLength: original.UTF16Length(m.OriginalStart, m.OriginalLength),
			Kind:           m.Kind,
			Features:       m.Features,
		}
	}
	result.Mappings = convertedMappings

	if len(result.Diagnostics) > 0 {
		convertedDiags := make([]protocol.MapperDiagnostic, len(result.Diagnostics))
		for i, d := range result.Diagnostics {
			convertedDiags[i] = protocol.MapperDiagnostic{
				MessageText: d.MessageText,
				Start:       original.UTF16Offset(d.Start),
				Length:      original.UTF16Length(d.Start, d.Length),
				Code:        d.Code,
			}
		}
		result.Diagnostics = convertedDiags
	}

	return result
}

func createMacroRuntime(opts protocol.TransformOptions) (*goja.Runtime, *goja.Symbol) {
	rt := goja.New()
	rawCodeSym := goja.NewSymbol("tscm.rawCode")

	baseDir := ""
	if opts.FileName != "" {
		baseDir = filepath.Dir(opts.FileName)
	} else if cwd, err := os.Getwd(); err == nil {
		baseDir = cwd
	}

	makeRaw := func(code string) *goja.Object {
		obj := rt.NewObject()
		_ = obj.SetSymbol(rawCodeSym, code)
		return obj
	}

	_ = rt.Set("raw", func(call goja.FunctionCall) goja.Value {
		arg := call.Argument(0)
		if !isJSString(arg) {
			panic(rt.NewTypeError("raw() expects a string, got %s", jsTypeof(arg)))
		}
		return makeRaw(arg.String())
	})

	_ = rt.Set("ident", func(call goja.FunctionCall) goja.Value {
		arg := call.Argument(0)
		if !isJSString(arg) || !isValidIdentifier(arg.String()) {
			panic(rt.NewTypeError("ident() expects a valid identifier string, got %v", arg))
		}
		return makeRaw(arg.String())
	})

	_ = rt.Set("quote", func(call goja.FunctionCall) goja.Value {
		s, err := serializeMacroValue(rt, rawCodeSym, call.Argument(0), make(map[*goja.Object]bool))
		if err != nil {
			panic(rt.NewGoError(err))
		}
		return rt.ToValue(s)
	})

	readTextFn := func(relativePath string) string {
		target := relativePath
		if !filepath.IsAbs(target) {
			target = filepath.Join(baseDir, relativePath)
		}
		data, err := os.ReadFile(target)
		if err != nil {
			panic(rt.NewGoError(err))
		}
		return string(data)
	}

	_ = rt.Set("readText", func(call goja.FunctionCall) goja.Value {
		arg := call.Argument(0)
		if !isJSString(arg) {
			panic(rt.NewTypeError("readText() expects a string path"))
		}
		return rt.ToValue(readTextFn(arg.String()))
	})

	_ = rt.Set("readJson", func(call goja.FunctionCall) goja.Value {
		arg := call.Argument(0)
		if !isJSString(arg) {
			panic(rt.NewTypeError("readJson() expects a string path"))
		}
		text := readTextFn(arg.String())
		jsonObj := rt.Get("JSON").ToObject(rt)
		parseFn, ok := goja.AssertFunction(jsonObj.Get("parse"))
		if !ok {
			panic(rt.NewGoError(errors.New("JSON.parse is unavailable")))
		}
		val, err := parseFn(jsonObj, rt.ToValue(text))
		if err != nil {
			panic(err)
		}
		return val
	})

	_ = rt.Set("define", func(call goja.FunctionCall) goja.Value {
		nameArg := call.Argument(0)
		if !isJSString(nameArg) || !isValidIdentifier(nameArg.String()) {
			panic(rt.NewTypeError("define() expects a valid identifier name"))
		}
		_ = rt.Set(nameArg.String(), call.Argument(1))
		return goja.Undefined()
	})

	// Redirect console to stderr so macro logs never corrupt stdout JSON-RPC.
	logStderr := func(call goja.FunctionCall) goja.Value {
		parts := make([]string, len(call.Arguments))
		for i, a := range call.Arguments {
			if a == nil {
				parts[i] = "undefined"
			} else {
				parts[i] = a.String()
			}
		}
		_, _ = fmt.Fprintln(os.Stderr, strings.Join(parts, " "))
		return goja.Undefined()
	}
	consoleObj := rt.NewObject()
	for _, method := range []string{"log", "info", "warn", "error", "debug"} {
		_ = consoleObj.Set(method, logStderr)
	}
	_ = rt.Set("console", consoleObj)

	options := opts.Options
	if options == nil {
		options = map[string]any{}
	}
	compilerOptions := opts.CompilerOptions
	if compilerOptions == nil {
		compilerOptions = map[string]any{}
	}
	_ = rt.Set("meta", map[string]any{
		"fileName":        opts.FileName,
		"dirName":         baseDir,
		"options":         options,
		"compilerOptions": compilerOptions,
	})

	installStandardWebAPIs(rt)
	return rt, rawCodeSym
}

// installStandardWebAPIs adds TextEncoder, TextDecoder, URLSearchParams, URL,
// and structuredClone helpers that are not part of core ECMAScript in Goja.
func installStandardWebAPIs(rt *goja.Runtime) {
	_ = rt.Set("__tscmEncodeUtf8", func(call goja.FunctionCall) goja.Value {
		bytes := []byte(call.Argument(0).String())
		ab := rt.NewArrayBuffer(bytes)
		uint8Val := rt.Get("Uint8Array")
		if _, ok := goja.AssertFunction(uint8Val); !ok {
			return rt.ToValue(bytes)
		}
		arr, err := rt.New(uint8Val, rt.ToValue(ab))
		if err != nil {
			return rt.ToValue(bytes)
		}
		return arr
	})

	_ = rt.Set("__tscmDecodeUtf8", func(call goja.FunctionCall) goja.Value {
		arg := call.Argument(0)
		if arg == nil || goja.IsUndefined(arg) {
			return rt.ToValue("")
		}
		var raw []byte
		if err := rt.ExportTo(arg, &raw); err == nil {
			if !utf8.Valid(raw) {
				return rt.ToValue(strings.ToValidUTF8(string(raw), "\uFFFD"))
			}
			return rt.ToValue(string(raw))
		}
		return rt.ToValue(arg.String())
	})

	_ = rt.Set("__tscmParseURL", func(call goja.FunctionCall) goja.Value {
		rawURL := call.Argument(0).String()
		var parsed *url.URL
		var err error
		if len(call.Arguments) > 1 && !goja.IsUndefined(call.Argument(1)) {
			var base *url.URL
			base, err = url.Parse(call.Argument(1).String())
			if err == nil {
				var rel *url.URL
				rel, err = url.Parse(rawURL)
				if err == nil {
					parsed = base.ResolveReference(rel)
				}
			}
		} else {
			parsed, err = url.Parse(rawURL)
		}
		if err != nil || parsed.Scheme == "" {
			panic(rt.NewTypeError("Invalid URL: %s", rawURL))
		}
		return rt.ToValue(map[string]any{
			"href":     parsed.String(),
			"protocol": parsed.Scheme + ":",
			"host":     parsed.Host,
			"hostname": parsed.Hostname(),
			"port":     parsed.Port(),
			"pathname": parsed.Path,
			"search": func() string {
				if parsed.RawQuery == "" {
					return ""
				}
				return "?" + parsed.RawQuery
			}(),
			"hash": func() string {
				if parsed.Fragment == "" {
					return ""
				}
				return "#" + parsed.Fragment
			}(),
			"rawQuery": parsed.RawQuery,
		})
	})

	_, _ = rt.RunProgram(standardWebAPIsProgram)
}

var standardWebAPIsProgram = goja.MustCompile("tscm-web-apis.js", `
		class TextEncoder {
			constructor() { this.encoding = "utf-8"; }
			encode(input = "") { return __tscmEncodeUtf8(String(input)); }
		}
		class TextDecoder {
			constructor(encoding = "utf-8") { this.encoding = String(encoding).toLowerCase(); }
			decode(input) { return __tscmDecodeUtf8(input); }
		}
		class URLSearchParams {
			constructor(init = "") {
				this._entries = [];
				const str = String(init).replace(/^\?/, "");
				if (str) {
					for (const part of str.split("&")) {
						const eq = part.indexOf("=");
						if (eq === -1) {
							this._entries.push([decodeURIComponent(part.replace(/\+/g, " ")), ""]);
						} else {
							this._entries.push([
								decodeURIComponent(part.slice(0, eq).replace(/\+/g, " ")),
								decodeURIComponent(part.slice(eq + 1).replace(/\+/g, " "))
							]);
						}
					}
				}
			}
			get(name) {
				const found = this._entries.find(([k]) => k === String(name));
				return found ? found[1] : null;
			}
			getAll(name) {
				return this._entries.filter(([k]) => k === String(name)).map(([, v]) => v);
			}
			has(name) { return this._entries.some(([k]) => k === String(name)); }
			append(name, value) { this._entries.push([String(name), String(value)]); }
			set(name, value) {
				const key = String(name);
				this._entries = this._entries.filter(([k]) => k !== key);
				this._entries.push([key, String(value)]);
			}
			delete(name) { this._entries = this._entries.filter(([k]) => k !== String(name)); }
			toString() {
				return this._entries.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
			}
		}
		class URL {
			constructor(input, base) {
				const info = base !== undefined ? __tscmParseURL(input, base) : __tscmParseURL(input);
				this.href = info.href;
				this.protocol = info.protocol;
				this.host = info.host;
				this.hostname = info.hostname;
				this.port = info.port;
				this.pathname = info.pathname;
				this.search = info.search;
				this.hash = info.hash;
				this.origin = this.protocol + "//" + this.host;
				this.searchParams = new URLSearchParams(info.rawQuery);
			}
			toString() { return this.href; }
		}
		function structuredClone(value, seen = new WeakMap()) {
			if (value === null || typeof value !== "object") return value;
			if (seen.has(value)) return seen.get(value);
			if (value instanceof Date) return new Date(value.getTime());
			if (value instanceof RegExp) return new RegExp(value.source, value.flags);
			if (Array.isArray(value)) {
				const out = [];
				seen.set(value, out);
				for (const item of value) out.push(structuredClone(item, seen));
				return out;
			}
			if (value instanceof Set) {
				const out = new Set();
				seen.set(value, out);
				for (const item of value) out.add(structuredClone(item, seen));
				return out;
			}
			if (value instanceof Map) {
				const out = new Map();
				seen.set(value, out);
				for (const [k, v] of value) out.set(structuredClone(k, seen), structuredClone(v, seen));
				return out;
			}
			const out = {};
			seen.set(value, out);
			for (const [k, v] of Object.entries(value)) out[k] = structuredClone(v, seen);
			return out;
		}
`, false)

func evaluateMacroBlockWithTimeout(code string, rt *goja.Runtime, fileName string, timeout time.Duration) (evalOutcome, error) {
	rt.ClearInterrupt()
	outcomeChan := make(chan evalOutcome, 1)
	errorChan := make(chan error, 1)

	go func() {
		defer func() {
			if r := recover(); r != nil {
				errorChan <- fmt.Errorf("%v", r)
			}
		}()
		outcome, err := evaluateMacroBlock(code, rt, fileName)
		if err != nil {
			errorChan <- err
			return
		}
		outcomeChan <- outcome
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case outcome := <-outcomeChan:
		return outcome, nil
	case err := <-errorChan:
		return evalOutcome{}, err
	case <-timer.C:
		rt.Interrupt("macro timeout")
		return evalOutcome{}, fmt.Errorf("macro execution timed out after %s", timeout)
	}
}

func evaluateMacroBlock(code string, rt *goja.Runtime, fileName string) (evalOutcome, error) {
	leadingTrimmed := stripLeadingTrivia(code)
	if len(leadingTrimmed) == 0 {
		return evalOutcome{hasValue: false}, nil
	}

	scriptFilename := "macro.js"
	if fileName != "" {
		scriptFilename = fileName + "#macro"
	}

	if !statementStartPattern.MatchString(leadingTrimmed) {
		exprCandidate := stripTrailingSemicolon(code)
		if prog, ok, err := tryCompile(scriptFilename, "(\n"+exprCandidate+"\n)"); err != nil {
			return evalOutcome{}, err
		} else if ok {
			val, err := rt.RunProgram(prog)
			if err != nil {
				return evalOutcome{}, err
			}
			return evalOutcome{hasValue: true, value: val}, nil
		}
	}

	// Statement/declaration block without top-level `return`: run in file context
	// so `const`, `let`, `var`, `function`, and `class` persist across blocks.
	if prog, ok, err := tryCompile(scriptFilename, code+"\n;undefined;"); err != nil {
		return evalOutcome{}, err
	} else if ok {
		if _, err := rt.RunProgram(prog); err != nil {
			return evalOutcome{}, err
		}
		return evalOutcome{hasValue: false}, nil
	}

	// Statement block with top-level `return`: run inside an IIFE and inline the
	// returned value (unless `undefined`).
	prog, err := goja.Compile(scriptFilename, "(function() {\n"+code+"\n})()", false)
	if err != nil {
		return evalOutcome{}, err
	}
	val, err := rt.RunProgram(prog)
	if err != nil {
		return evalOutcome{}, err
	}
	if val == nil || goja.IsUndefined(val) {
		return evalOutcome{hasValue: false}, nil
	}
	return evalOutcome{hasValue: true, value: val}, nil
}

func tryCompile(filename, source string) (*goja.Program, bool, error) {
	prog, err := goja.Compile(filename, source, false)
	if err == nil {
		return prog, true, nil
	}
	if isSyntaxError(err) {
		return nil, false, nil
	}
	return nil, false, err
}

func isSyntaxError(err error) bool {
	var compilerSyntaxErr *goja.CompilerSyntaxError
	if errors.As(err, &compilerSyntaxErr) {
		return true
	}
	var parseErrList parser.ErrorList
	if errors.As(err, &parseErrList) {
		return true
	}
	var parseErr *parser.Error
	return errors.As(err, &parseErr)
}

func classifyMacroError(rt *goja.Runtime, err error) (int, string) {
	var serErr *macroSerializeError
	if errors.As(err, &serErr) {
		return DiagnosticMacroSerializeError, serErr.Error()
	}
	if isSyntaxError(err) {
		return DiagnosticMacroSyntaxError, fmt.Sprintf("Macro syntax error: %s", err.Error())
	}
	var ex *goja.Exception
	if errors.As(err, &ex) {
		val := ex.Value()
		if obj, ok := val.(*goja.Object); ok {
			if syntaxCtor := rt.Get("SyntaxError"); syntaxCtor != nil {
				if ctorObj, ok := syntaxCtor.(*goja.Object); ok && rt.InstanceOf(obj, ctorObj) {
					return DiagnosticMacroSyntaxError, fmt.Sprintf("Macro syntax error: %s", obj.Get("message").String())
				}
			}
			name := obj.Get("name")
			msg := obj.Get("message")
			if name != nil && !goja.IsUndefined(name) && msg != nil && !goja.IsUndefined(msg) {
				return DiagnosticMacroRuntimeError, fmt.Sprintf("Macro execution error: %s: %s", name.String(), msg.String())
			}
		}
		return DiagnosticMacroRuntimeError, fmt.Sprintf("Macro execution error: %s", ex.String())
	}
	return DiagnosticMacroRuntimeError, fmt.Sprintf("Macro execution error: %s", err.Error())
}

func isJSString(val goja.Value) bool {
	if val == nil || goja.IsUndefined(val) || goja.IsNull(val) {
		return false
	}
	if _, isObj := val.(*goja.Object); isObj {
		return false
	}
	_, ok := val.Export().(string)
	return ok
}

func jsTypeof(val goja.Value) string {
	if val == nil || goja.IsUndefined(val) {
		return "undefined"
	}
	if goja.IsNull(val) {
		return "object"
	}
	if _, isCallable := goja.AssertFunction(val); isCallable {
		return "function"
	}
	if goja.IsBigInt(val) {
		return "bigint"
	}
	if _, isObj := val.(*goja.Object); isObj {
		return "object"
	}
	switch val.Export().(type) {
	case bool:
		return "boolean"
	case string:
		return "string"
	case int64, float64:
		return "number"
	default:
		if _, ok := val.(*goja.Symbol); ok {
			return "symbol"
		}
		return "object"
	}
}
