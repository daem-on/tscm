package protocol

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

const (
	ErrCodeParseError     = -32700
	ErrCodeInvalidRequest = -32600
	ErrCodeMethodNotFound = -32601
	ErrCodeInvalidParams  = -32602
	ErrCodeInternalError  = -32603
)

var contentLengthRe = regexp.MustCompile(`(?im)^Content-Length:\s*(\d+)\s*$`)

// TransformFunc transforms a source file using the given project parameters.
type TransformFunc func(content string, encoding PositionEncoding, opts TransformOptions) TransformResult

// TransformOptions holds per-file and per-project options passed to TransformFunc.
type TransformOptions struct {
	FileName         string
	Options          map[string]any
	CompilerOptions  map[string]any
	IncludeSourceMap bool
}

// Server implements the TypeScript content mapper JSON-RPC 2.0 protocol over stdio.
type Server struct {
	transform        TransformFunc
	logMu            sync.Mutex
	logTransforms    func(contents string)
	mu               sync.RWMutex
	positionEncoding *PositionEncoding
	openProjects     map[string]OpenProjectParams
}

// NewServer creates a new content mapper protocol server.
func NewServer(transform TransformFunc, logTransforms bool) *Server {
	s := &Server{
		transform:    transform,
		openProjects: make(map[string]OpenProjectParams),
	}
	if logTransforms {
		exePath, err := os.Executable()
		dir := "."
		if err == nil {
			dir = filepath.Dir(exePath)
		}
		logPath := filepath.Join(dir, fmt.Sprintf("%d.mapped.md", os.Getpid()))
		s.logTransforms = func(contents string) {
			f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
			if err != nil {
				return
			}
			_, _ = f.WriteString(contents)
			_ = f.Close()
		}
	}
	return s
}

type jsonRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  *string         `json:"method"`
	Params  json.RawMessage `json:"params"`
}

type jsonRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result"`
}

type jsonRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type jsonRPCErrorResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Error   jsonRPCError    `json:"error"`
}

// Serve reads Content-Length framed JSON-RPC messages from in and writes responses to out.
// Transform requests run concurrently while lifecycle methods execute sequentially.
func (s *Server) Serve(in io.Reader, out io.Writer) error {
	reader := bufio.NewReader(in)
	writer := bufio.NewWriter(out)
	var writeMu sync.Mutex
	var writeErr error
	var wg sync.WaitGroup

	send := func(msg any) {
		payload, err := json.Marshal(msg)
		if err != nil {
			return
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		if writeErr != nil {
			return
		}
		if _, err := fmt.Fprintf(writer, "Content-Length: %d\r\n\r\n", len(payload)); err != nil {
			writeErr = err
			return
		}
		if _, err := writer.Write(payload); err != nil {
			writeErr = err
			return
		}
		if err := writer.Flush(); err != nil {
			writeErr = err
		}
	}

	for {
		payload, err := readFramedMessage(reader)
		if err != nil {
			wg.Wait()
			if errors.Is(err, io.EOF) {
				writeMu.Lock()
				defer writeMu.Unlock()
				return writeErr
			}
			return err
		}

		s.handlePayload(payload, send, &wg)

		writeMu.Lock()
		err = writeErr
		writeMu.Unlock()
		if err != nil {
			wg.Wait()
			return err
		}
	}
}

func readFramedMessage(r *bufio.Reader) ([]byte, error) {
	var headerBuf strings.Builder
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			if errors.Is(err, io.EOF) && headerBuf.Len() == 0 && len(line) == 0 {
				return nil, io.EOF
			}
			if errors.Is(err, io.EOF) {
				return nil, io.ErrUnexpectedEOF
			}
			return nil, err
		}
		headerBuf.WriteString(line)
		if line == "\r\n" || strings.HasSuffix(headerBuf.String(), "\r\n\r\n") {
			break
		}
	}

	header := strings.TrimSuffix(headerBuf.String(), "\r\n\r\n")
	header = strings.ReplaceAll(header, "\r\n", "\n")
	match := contentLengthRe.FindStringSubmatch(header)
	if match == nil {
		return nil, errors.New("missing Content-Length header")
	}

	length, err := strconv.Atoi(match[1])
	if err != nil || length < 0 {
		return nil, fmt.Errorf("invalid Content-Length: %q", match[1])
	}

	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

func (s *Server) handlePayload(payload []byte, send func(any), wg *sync.WaitGroup) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(payload, &raw); err != nil {
		writeError(send, json.RawMessage("null"), ErrCodeParseError, "Parse error")
		return
	}

	var req jsonRPCRequest
	if err := json.Unmarshal(payload, &req); err != nil || !isValidRequest(req) {
		writeError(send, json.RawMessage("null"), ErrCodeInvalidRequest, "Invalid request")
		return
	}

	switch *req.Method {
	case "initialize":
		var params InitializeParams
		if len(req.Params) > 0 && string(req.Params) != "null" {
			if err := json.Unmarshal(req.Params, &params); err != nil {
				writeError(send, req.ID, ErrCodeInternalError, err.Error())
				return
			}
		}
		res, err := s.initializeProtocol(params)
		if err != nil {
			writeError(send, req.ID, ErrCodeInternalError, err.Error())
			return
		}
		writeResult(send, req.ID, res)

	case "openProject":
		params, ok := parseOpenProjectParams(req.Params)
		if !ok {
			writeError(send, req.ID, ErrCodeInvalidParams, "openProject requires string configFileName and projectHandle parameters and an object compilerOptions parameter")
			return
		}
		s.mu.Lock()
		s.openProjects[params.ProjectHandle] = params
		s.mu.Unlock()
		writeResult(send, req.ID, OpenProjectResult{})

	case "transform":
		params, ok := parseTransformParams(req.Params)
		if !ok {
			writeError(send, req.ID, ErrCodeInvalidParams, "transform requires string fileName, content, and projectHandle parameters")
			return
		}
		s.mu.RLock()
		enc := s.positionEncoding
		project, exists := s.openProjects[params.ProjectHandle]
		s.mu.RUnlock()

		if enc == nil {
			writeError(send, req.ID, ErrCodeInternalError, "The mapper has not been initialized")
			return
		}
		if !exists {
			writeError(send, req.ID, ErrCodeInternalError, fmt.Sprintf("Project has not been opened: %s", params.ProjectHandle))
			return
		}
		encoding := *enc
		reqID := append(json.RawMessage(nil), req.ID...)
		wg.Add(1)
		go func() {
			defer wg.Done()
			result := s.transform(params.Content, encoding, TransformOptions{
				FileName:         params.FileName,
				Options:          project.Options,
				CompilerOptions:  project.CompilerOptions,
				IncludeSourceMap: params.SourceMap,
			})
			s.appendMappedResult(params.FileName, result)
			if params.OmitMappings {
				writeResult(send, reqID, compactTransformResult{
					Text:                 result.Text,
					Extension:            result.Extension,
					SourceMap:            result.SourceMap,
					DiagnosticDirectives: result.DiagnosticDirectives,
					Diagnostics:          result.Diagnostics,
					Supplemental:         result.Supplemental,
				})
				return
			}
			writeResult(send, reqID, result)
		}()

	case "closeProject":
		params, ok := parseCloseProjectParams(req.Params)
		if !ok {
			writeError(send, req.ID, ErrCodeInvalidParams, "closeProject requires a string projectHandle parameter")
			return
		}
		s.mu.Lock()
		delete(s.openProjects, params.ProjectHandle)
		s.mu.Unlock()
		writeResult(send, req.ID, nil)

	default:
		writeError(send, req.ID, ErrCodeMethodNotFound, fmt.Sprintf("Method not found: %s", *req.Method))
	}
}

type compactTransformResult struct {
	Text                 string                `json:"text"`
	Extension            string                `json:"extension"`
	SourceMap            *SourceMap            `json:"sourceMap,omitempty"`
	DiagnosticDirectives *DiagnosticDirectives `json:"diagnosticDirectives,omitempty"`
	Diagnostics          []MapperDiagnostic    `json:"diagnostics,omitempty"`
	Supplemental         []MappedOutput        `json:"supplemental,omitempty"`
}

func isValidRequest(req jsonRPCRequest) bool {
	if req.JSONRPC != "2.0" || req.Method == nil {
		return false
	}
	if len(req.ID) == 0 {
		return false
	}
	var idStr string
	if err := json.Unmarshal(req.ID, &idStr); err == nil {
		return true
	}
	var idNum float64
	if err := json.Unmarshal(req.ID, &idNum); err == nil {
		return !math.IsNaN(idNum) && !math.IsInf(idNum, 0)
	}
	return false
}

func parseOpenProjectParams(raw json.RawMessage) (OpenProjectParams, bool) {
	var fields map[string]json.RawMessage
	if err := unmarshalObject(raw, &fields); err != nil {
		return OpenProjectParams{}, false
	}
	configFileName, ok := unmarshalStringField(fields, "configFileName")
	if !ok {
		return OpenProjectParams{}, false
	}
	projectHandle, ok := unmarshalStringField(fields, "projectHandle")
	if !ok {
		return OpenProjectParams{}, false
	}
	compilerOptionsRaw, hasCompilerOpts := fields["compilerOptions"]
	if !hasCompilerOpts {
		return OpenProjectParams{}, false
	}
	var compilerOptions map[string]any
	if err := unmarshalObject(compilerOptionsRaw, &compilerOptions); err != nil {
		return OpenProjectParams{}, false
	}

	var options map[string]any
	if optsRaw, hasOpts := fields["options"]; hasOpts {
		if err := unmarshalObject(optsRaw, &options); err != nil {
			return OpenProjectParams{}, false
		}
	}

	return OpenProjectParams{
		ConfigFileName:  configFileName,
		ProjectHandle:   projectHandle,
		Options:         options,
		CompilerOptions: compilerOptions,
	}, true
}

func parseTransformParams(raw json.RawMessage) (TransformParams, bool) {
	var fields map[string]json.RawMessage
	if err := unmarshalObject(raw, &fields); err != nil {
		return TransformParams{}, false
	}
	fileName, ok := unmarshalStringField(fields, "fileName")
	if !ok {
		return TransformParams{}, false
	}
	content, ok := unmarshalStringField(fields, "content")
	if !ok {
		return TransformParams{}, false
	}
	projectHandle, ok := unmarshalStringField(fields, "projectHandle")
	if !ok {
		return TransformParams{}, false
	}
	sourceMap, ok := unmarshalOptionalBoolField(fields, "sourceMap")
	if !ok {
		return TransformParams{}, false
	}
	omitMappings, ok := unmarshalOptionalBoolField(fields, "omitMappings")
	if !ok {
		return TransformParams{}, false
	}
	return TransformParams{
		FileName:      fileName,
		Content:       content,
		ProjectHandle: projectHandle,
		SourceMap:     sourceMap,
		OmitMappings:  omitMappings,
	}, true
}

func parseCloseProjectParams(raw json.RawMessage) (CloseProjectParams, bool) {
	var fields map[string]json.RawMessage
	if err := unmarshalObject(raw, &fields); err != nil {
		return CloseProjectParams{}, false
	}
	projectHandle, ok := unmarshalStringField(fields, "projectHandle")
	if !ok {
		return CloseProjectParams{}, false
	}
	return CloseProjectParams{ProjectHandle: projectHandle}, true
}

func unmarshalObject[T any](raw json.RawMessage, target *map[string]T) error {
	trimmed := strings.TrimSpace(string(raw))
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("expected JSON object")
	}
	return json.Unmarshal(raw, target)
}

func unmarshalStringField(fields map[string]json.RawMessage, key string) (string, bool) {
	raw, ok := fields[key]
	if !ok {
		return "", false
	}
	trimmed := strings.TrimSpace(string(raw))
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	return s, true
}

func unmarshalOptionalBoolField(fields map[string]json.RawMessage, key string) (bool, bool) {
	raw, ok := fields[key]
	if !ok {
		return false, true
	}
	var b bool
	if err := json.Unmarshal(raw, &b); err != nil {
		return false, false
	}
	return b, true
}

func (s *Server) initializeProtocol(params InitializeParams) (InitializeResult, error) {
	var chosen PositionEncoding
	hasUTF8 := false
	hasUTF16 := false
	for _, enc := range params.PositionEncodings {
		if enc == PositionEncodingUTF8 {
			hasUTF8 = true
		} else if enc == PositionEncodingUTF16 {
			hasUTF16 = true
		}
	}
	if hasUTF8 {
		chosen = PositionEncodingUTF8
	} else if hasUTF16 {
		chosen = PositionEncodingUTF16
	} else {
		return InitializeResult{}, errors.New("The host does not support UTF-8 or UTF-16 positions")
	}

	s.mu.Lock()
	s.positionEncoding = &chosen
	s.mu.Unlock()
	return InitializeResult{
		PositionEncoding: chosen,
		DiagnosticSource: "tscm",
	}, nil
}

func (s *Server) appendMappedResult(fileName string, result TransformResult) {
	if s.logTransforms == nil {
		return
	}

	type outputEntry struct {
		fileName string
		text     string
	}
	outputs := []outputEntry{{fileName: fileName, text: result.Text}}
	for idx, sup := range result.Supplemental {
		outputs = append(outputs, outputEntry{
			fileName: fmt.Sprintf("%s.%d%s", fileName, idx, sup.Extension),
			text:     sup.Text,
		})
	}

	var b strings.Builder
	b.WriteString("# ")
	b.WriteString(headingText(fileName))
	b.WriteString("\n\n")
	for _, output := range outputs {
		fence := codeFence(output.text)
		b.WriteString("## ")
		b.WriteString(headingText(output.fileName))
		b.WriteString("\n\n")
		b.WriteString(fence)
		b.WriteString("ts\n")
		b.WriteString(output.text)
		b.WriteString("\n")
		b.WriteString(fence)
		b.WriteString("\n\n")
	}

	s.logMu.Lock()
	s.logTransforms(b.String())
	s.logMu.Unlock()
}

var newlineRe = regexp.MustCompile(`[\r\n]+`)
var backtickRunRe = regexp.MustCompile("`+")

func headingText(value string) string {
	return newlineRe.ReplaceAllString(value, " ")
}

func codeFence(text string) string {
	longest := 0
	for _, match := range backtickRunRe.FindAllString(text, -1) {
		if len(match) > longest {
			longest = len(match)
		}
	}
	if longest < 3 {
		return "```"
	}
	return strings.Repeat("`", longest+1)
}

func writeResult(send func(any), id json.RawMessage, result any) {
	send(jsonRPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
	})
}

func writeError(send func(any), id json.RawMessage, code int, message string) {
	send(jsonRPCErrorResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error:   jsonRPCError{Code: code, Message: message},
	})
}
