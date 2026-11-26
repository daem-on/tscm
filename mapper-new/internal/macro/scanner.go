package macro

import (
	"strings"
	"unicode/utf8"

	"tscm-mapper/internal/protocol"
)

const (
	DiagnosticUnterminatedMacro    = 1001
	DiagnosticMacroSyntaxError     = 1002
	DiagnosticMacroRuntimeError    = 1003
	DiagnosticMacroSerializeError  = 1004
)

type macroBlockSpan struct {
	start int
	end   int
	code  string
}

var regexPrefixKeywords = map[string]bool{
	"as":         true,
	"await":      true,
	"case":       true,
	"default":    true,
	"delete":     true,
	"do":         true,
	"else":       true,
	"export":     true,
	"extends":    true,
	"implements": true,
	"in":         true,
	"instanceof": true,
	"new":        true,
	"of":         true,
	"return":     true,
	"satisfies":  true,
	"throw":      true,
	"typeof":     true,
	"void":       true,
	"yield":      true,
}

// scanMacroBlocks finds all `@{ ... }` macro blocks outside of strings,
// comments, and regex literals. It also scans inside template literal
// `${ ... }` interpolations so macros can be embedded in template strings.
func scanMacroBlocks(content string) ([]macroBlockSpan, []protocol.MapperDiagnostic) {
	blocks, diagnostics, _ := scanRange(content, 0, false)
	return blocks, diagnostics
}

// scanBalancedBlock scans from just after `@{` until its matching `}`,
// respecting strings, template literals, comments, and regex literals.
func scanBalancedBlock(content string, start int) int {
	_, _, end := scanRange(content, start, true)
	return end
}

// scanRange implements both top-level macro scanning (balanced=false) and
// balanced brace scanning inside `@{ ... }` (balanced=true) without duplicating
// the underlying JavaScript/TypeScript token scanner.
func scanRange(content string, start int, balanced bool) ([]macroBlockSpan, []protocol.MapperDiagnostic, int) {
	var blocks []macroBlockSpan
	var diagnostics []protocol.MapperDiagnostic
	var templateBraceDepths []int
	depth := 1
	canStartRegex := true
	i := start

	for i < len(content) {
		ch := content[i]

		if isASCIIWhitespace(ch) {
			i++
			continue
		}

		// Line comment
		if ch == '/' && i+1 < len(content) && content[i+1] == '/' {
			i = skipLineComment(content, i+2)
			continue
		}

		// Block comment
		if ch == '/' && i+1 < len(content) && content[i+1] == '*' {
			i = skipBlockComment(content, i+2)
			continue
		}

		// Single or double quoted string
		if ch == '\'' || ch == '"' {
			i = skipQuotedString(content, i+1, ch)
			canStartRegex = false
			continue
		}

		// Template literal
		if ch == '`' {
			nextIdx, interpolated := scanTemplateLiteral(content, i+1)
			if interpolated {
				templateBraceDepths = append(templateBraceDepths, 0)
				canStartRegex = true
			} else {
				canStartRegex = false
			}
			i = nextIdx
			continue
		}

		// Macro block start: @{
		if !balanced && ch == '@' && i+1 < len(content) && content[i+1] == '{' {
			end := scanBalancedBlock(content, i+2)
			if end == -1 {
				diagnostics = append(diagnostics, protocol.MapperDiagnostic{
					Code:        DiagnosticUnterminatedMacro,
					MessageText: "Unterminated macro block '@{'.",
					Start:       i,
					Length:      2,
				})
				break
			}
			blocks = append(blocks, macroBlockSpan{
				start: i,
				end:   end,
				code:  content[i+2 : end-1],
			})
			i = end
			canStartRegex = false
			continue
		}

		// Regex literal vs division
		if ch == '/' {
			if canStartRegex {
				i = skipRegexLiteral(content, i+1)
				canStartRegex = false
			} else {
				i++
				canStartRegex = true
			}
			continue
		}

		// Track braces for template literal `${ ... }` exits and balanced blocks
		if ch == '{' {
			if len(templateBraceDepths) > 0 {
				templateBraceDepths[len(templateBraceDepths)-1]++
			} else if balanced {
				depth++
			}
			i++
			canStartRegex = true
			continue
		}

		if ch == '}' {
			if len(templateBraceDepths) > 0 {
				top := len(templateBraceDepths) - 1
				if templateBraceDepths[top] == 0 {
					templateBraceDepths = templateBraceDepths[:top]
					nextIdx, interpolated := scanTemplateLiteral(content, i+1)
					if interpolated {
						templateBraceDepths = append(templateBraceDepths, 0)
						canStartRegex = true
					} else {
						canStartRegex = false
					}
					i = nextIdx
					continue
				}
				templateBraceDepths[top]--
				i++
				canStartRegex = true
				continue
			}

			if balanced {
				depth--
				i++
				if depth == 0 {
					return blocks, diagnostics, i
				}
				canStartRegex = true
				continue
			}

			i++
			canStartRegex = true
			continue
		}

		if ch == ')' || ch == ']' {
			i++
			canStartRegex = false
			continue
		}

		if i+1 < len(content) && ((ch == '+' && content[i+1] == '+') || (ch == '-' && content[i+1] == '-')) {
			i += 2
			canStartRegex = false
			continue
		}

		if isASCIIDigit(ch) {
			i = skipNumericLiteral(content, i)
			canStartRegex = false
			continue
		}

		if isIdentifierStartByte(ch) {
			end := skipIdentifier(content, i)
			canStartRegex = regexPrefixKeywords[content[i:end]]
			i = end
			continue
		}

		i++
		canStartRegex = true
	}

	return blocks, diagnostics, -1
}

func skipLineComment(content string, start int) int {
	i := start
	for i < len(content) {
		ch := content[i]
		if ch == '\n' || ch == '\r' {
			return i + 1
		}
		i++
	}
	return i
}

func skipBlockComment(content string, start int) int {
	if idx := strings.Index(content[start:], "*/"); idx >= 0 {
		return start + idx + 2
	}
	return len(content)
}

func skipQuotedString(content string, start int, quote byte) int {
	i := start
	for i < len(content) {
		ch := content[i]
		if ch == '\\' {
			i += escapedStep(content, i)
			continue
		}
		if ch == quote || ch == '\n' || ch == '\r' {
			return i + 1
		}
		i++
	}
	return i
}

func scanTemplateLiteral(content string, start int) (index int, interpolated bool) {
	i := start
	for i < len(content) {
		ch := content[i]
		if ch == '\\' {
			i += escapedStep(content, i)
			continue
		}
		if ch == '`' {
			return i + 1, false
		}
		if ch == '$' && i+1 < len(content) && content[i+1] == '{' {
			return i + 2, true
		}
		i++
	}
	return i, false
}

func skipRegexLiteral(content string, start int) int {
	i := start
	inClass := false
	for i < len(content) {
		ch := content[i]
		if ch == '\\' {
			i += escapedStep(content, i)
			continue
		}
		if ch == '\n' || ch == '\r' {
			return i
		}
		if ch == '[' {
			inClass = true
			i++
			continue
		}
		if ch == ']' {
			inClass = false
			i++
			continue
		}
		if ch == '/' && !inClass {
			i++
			for i < len(content) && isASCIIAlpha(content[i]) {
				i++
			}
			return i
		}
		i++
	}
	return i
}

func escapedStep(content string, backslashIdx int) int {
	if backslashIdx+1 >= len(content) {
		return 1
	}
	_, size := utf8.DecodeRuneInString(content[backslashIdx+1:])
	if size <= 0 {
		return 2
	}
	return 1 + size
}

func skipNumericLiteral(content string, start int) int {
	i := start
	for i < len(content) {
		ch := content[i]
		if isASCIIAlphaNumeric(ch) || ch == '_' || ch == '.' {
			i++
			continue
		}
		if (ch == '+' || ch == '-') && i > 0 && (content[i-1] == 'e' || content[i-1] == 'E') {
			i++
			continue
		}
		break
	}
	return i
}

func skipIdentifier(content string, start int) int {
	i := start + 1
	for i < len(content) && isIdentifierPartByte(content[i]) {
		i++
	}
	return i
}

func stripLeadingTrivia(code string) string {
	i := 0
	for i < len(code) {
		ch := code[i]
		if isASCIIWhitespace(ch) {
			i++
			continue
		}
		if ch == '/' && i+1 < len(code) && code[i+1] == '/' {
			i = skipLineComment(code, i+2)
			continue
		}
		if ch == '/' && i+1 < len(code) && code[i+1] == '*' {
			i = skipBlockComment(code, i+2)
			continue
		}
		break
	}
	return code[i:]
}

func stripTrailingSemicolon(code string) string {
	trimmed := strings.TrimRight(code, " \t\n\r\v\f")
	if strings.HasSuffix(trimmed, ";") {
		return strings.TrimRight(trimmed[:len(trimmed)-1], " \t\n\r\v\f")
	}
	return trimmed
}

func isASCIIWhitespace(ch byte) bool {
	return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '\v' || ch == '\f'
}

func isASCIIDigit(ch byte) bool {
	return ch >= '0' && ch <= '9'
}

func isASCIIAlpha(ch byte) bool {
	return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')
}

func isASCIIAlphaNumeric(ch byte) bool {
	return isASCIIDigit(ch) || isASCIIAlpha(ch)
}

func isIdentifierStartByte(ch byte) bool {
	return isASCIIAlpha(ch) || ch == '$' || ch == '_' || ch >= 0x80
}

func isIdentifierPartByte(ch byte) bool {
	return isIdentifierStartByte(ch) || isASCIIDigit(ch)
}
