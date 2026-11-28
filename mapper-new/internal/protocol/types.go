package protocol

import (
	"encoding/json"
	"fmt"
)

type PositionEncoding string

const (
	PositionEncodingUTF8  PositionEncoding = "utf-8"
	PositionEncodingUTF16 PositionEncoding = "utf-16"
)

type InitializeParams struct {
	PositionEncodings []PositionEncoding `json:"positionEncodings"`
	Locale            string             `json:"locale,omitempty"`
}

type InitializeResult struct {
	PositionEncoding PositionEncoding `json:"positionEncoding"`
	DiagnosticSource string           `json:"diagnosticSource"`
}

type OpenProjectParams struct {
	ConfigFileName  string         `json:"configFileName"`
	ProjectHandle   string         `json:"projectHandle"`
	Options         map[string]any `json:"options,omitempty"`
	CompilerOptions map[string]any `json:"compilerOptions"`
}

type OpenProjectResult struct {
	ConfigIdentity    string             `json:"configIdentity,omitempty"`
	WatchedFiles      []string           `json:"watchedFiles,omitempty"`
	OptionDiagnostics []OptionDiagnostic `json:"optionDiagnostics,omitempty"`
}

type OptionDiagnostic struct {
	Path        []any  `json:"path"`
	MessageText string `json:"messageText"`
	Code        int    `json:"code"`
}

type TransformParams struct {
	FileName      string `json:"fileName"`
	Content       string `json:"content"`
	ProjectHandle string `json:"projectHandle"`
	SourceMap     bool   `json:"sourceMap,omitempty"`
	OmitMappings  bool   `json:"omitMappings,omitempty"`
}

// SourceMap represents a Source Map v3 object.
type SourceMap struct {
	Version        int      `json:"version"`
	File           string   `json:"file,omitempty"`
	Sources        []string `json:"sources"`
	SourcesContent []string `json:"sourcesContent,omitempty"`
	Names          []string `json:"names"`
	Mappings       string   `json:"mappings"`
}

type SpanMapKind int

const (
	SpanMapKindVerbatim SpanMapKind = 0
	SpanMapKindAtom     SpanMapKind = 1
	SpanMapKindAlias    SpanMapKind = 2
)

type SpanMapFeature int

const (
	SpanMapFeatureNone               SpanMapFeature = 0
	SpanMapFeatureHover              SpanMapFeature = 1 << 0
	SpanMapFeatureSignatureHelp      SpanMapFeature = 1 << 1
	SpanMapFeatureCompletion         SpanMapFeature = 1 << 2
	SpanMapFeatureDefinition         SpanMapFeature = 1 << 3
	SpanMapFeatureTypeDefinition     SpanMapFeature = 1 << 4
	SpanMapFeatureImplementation     SpanMapFeature = 1 << 5
	SpanMapFeatureReferences         SpanMapFeature = 1 << 6
	SpanMapFeatureDocumentHighlights SpanMapFeature = 1 << 7
	SpanMapFeatureRename             SpanMapFeature = 1 << 8
	SpanMapFeatureCallHierarchy      SpanMapFeature = 1 << 9
	SpanMapFeatureCodeActions        SpanMapFeature = 1 << 10
	SpanMapFeatureFormatting         SpanMapFeature = 1 << 11
	SpanMapFeatureInlayHints         SpanMapFeature = 1 << 12
	SpanMapFeatureSemanticTokens     SpanMapFeature = 1 << 13
	SpanMapFeatureFoldingRanges      SpanMapFeature = 1 << 14
	SpanMapFeatureSelectionRanges    SpanMapFeature = 1 << 15
	SpanMapFeatureLinkedEditing      SpanMapFeature = 1 << 16
	SpanMapFeatureAutoInsert         SpanMapFeature = 1 << 17
	SpanMapFeatureDocumentSymbols    SpanMapFeature = 1 << 18
	SpanMapFeatureCodeLens           SpanMapFeature = 1 << 19
	SpanMapFeatureAll                SpanMapFeature = (1 << 20) - 1
)

// SpanMapping encodes as a 5- or 6-element JSON tuple:
// [virtualStart, virtualLength, originalStart, originalLength, kind(, features)].
type SpanMapping struct {
	VirtualStart   int
	VirtualLength  int
	OriginalStart  int
	OriginalLength int
	Kind           SpanMapKind
	Features       *SpanMapFeature
}

func (m SpanMapping) MarshalJSON() ([]byte, error) {
	if m.Features != nil {
		return json.Marshal([6]int{
			m.VirtualStart,
			m.VirtualLength,
			m.OriginalStart,
			m.OriginalLength,
			int(m.Kind),
			int(*m.Features),
		})
	}
	return json.Marshal([5]int{
		m.VirtualStart,
		m.VirtualLength,
		m.OriginalStart,
		m.OriginalLength,
		int(m.Kind),
	})
}

func (m *SpanMapping) UnmarshalJSON(data []byte) error {
	var raw []int
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if len(raw) < 5 || len(raw) > 6 {
		return fmt.Errorf("expected 5 or 6 elements in SpanMapping, got %d", len(raw))
	}
	m.VirtualStart = raw[0]
	m.VirtualLength = raw[1]
	m.OriginalStart = raw[2]
	m.OriginalLength = raw[3]
	m.Kind = SpanMapKind(raw[4])
	if len(raw) == 6 {
		f := SpanMapFeature(raw[5])
		m.Features = &f
	} else {
		m.Features = nil
	}
	return nil
}

type DiagnosticDirectivePolicy int

const (
	DiagnosticDirectivePolicyIgnore DiagnosticDirectivePolicy = 0
	DiagnosticDirectivePolicyExpect DiagnosticDirectivePolicy = 1
)

type UnusedExpectDirectiveDiagnostic struct {
	Code        int    `json:"code"`
	MessageText string `json:"messageText"`
}

type MappedDiagnosticDirective struct {
	OriginalStart              int
	OriginalLength             int
	VirtualStart               int
	VirtualEnd                 int
	Policy                     DiagnosticDirectivePolicy
	UnusedExpectDirectiveIndex *int
}

func (d MappedDiagnosticDirective) MarshalJSON() ([]byte, error) {
	if d.UnusedExpectDirectiveIndex != nil {
		return json.Marshal([6]int{
			d.OriginalStart,
			d.OriginalLength,
			d.VirtualStart,
			d.VirtualEnd,
			int(d.Policy),
			*d.UnusedExpectDirectiveIndex,
		})
	}
	return json.Marshal([5]int{
		d.OriginalStart,
		d.OriginalLength,
		d.VirtualStart,
		d.VirtualEnd,
		int(d.Policy),
	})
}

type DiagnosticDirectives struct {
	UnusedExpectDirectiveDiagnostics []UnusedExpectDirectiveDiagnostic `json:"unusedExpectDirectiveDiagnostics"`
	Directives                       []MappedDiagnosticDirective       `json:"directives"`
}

type MappedOutput struct {
	Text                 string                `json:"text"`
	Extension            string                `json:"extension"`
	Mappings             []SpanMapping         `json:"mappings"`
	DiagnosticDirectives *DiagnosticDirectives `json:"diagnosticDirectives,omitempty"`
}

type MapperDiagnostic struct {
	MessageText string `json:"messageText"`
	Start       int    `json:"start"`
	Length      int    `json:"length"`
	Code        int    `json:"code"`
}

type TransformResult struct {
	Text                 string                `json:"text"`
	Extension            string                `json:"extension"`
	Mappings             []SpanMapping         `json:"mappings"`
	SourceMap            *SourceMap            `json:"sourceMap,omitempty"`
	DiagnosticDirectives *DiagnosticDirectives `json:"diagnosticDirectives,omitempty"`
	Diagnostics          []MapperDiagnostic    `json:"diagnostics,omitempty"`
	Supplemental         []MappedOutput        `json:"supplemental,omitempty"`
}

type CloseProjectParams struct {
	ProjectHandle string `json:"projectHandle"`
}
