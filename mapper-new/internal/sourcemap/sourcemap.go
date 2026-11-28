package sourcemap

import (
	"path/filepath"
	"strings"
	"unicode/utf8"

	"tscm-mapper/internal/protocol"
)

const vlqAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

// Generate creates a Source Map v3 mapping generated output back to original
// source using UTF-8 byte-offset SpanMappings.
func Generate(fileName, original, generated string, spans []protocol.SpanMapping) *protocol.SourceMap {
	source := filepath.ToSlash(fileName)

	var mappings strings.Builder
	origPos := newLineCursor(original)

	genLine := 0
	genCol := 0
	prevGenCol := 0
	prevOrigLine := 0
	prevOrigCol := 0
	needComma := false

	emitSegment := func(origLine, origCol int) {
		if needComma {
			mappings.WriteByte(',')
		}
		encodeVLQ(&mappings, genCol-prevGenCol)
		encodeVLQ(&mappings, 0) // source index is always 0
		encodeVLQ(&mappings, origLine-prevOrigLine)
		encodeVLQ(&mappings, origCol-prevOrigCol)
		prevGenCol = genCol
		prevOrigLine = origLine
		prevOrigCol = origCol
		needComma = true
	}

	emitNewline := func() {
		mappings.WriteByte(';')
		genLine++
		genCol = 0
		prevGenCol = 0
		needComma = false
	}

	advanceGenerated := func(segment string) {
		for i := 0; i < len(segment); {
			b := segment[i]
			if b == '\r' {
				if i+1 < len(segment) && segment[i+1] == '\n' {
					i += 2
				} else {
					i++
				}
				emitNewline()
				continue
			}
			if b == '\n' {
				i++
				emitNewline()
				continue
			}
			if b < utf8.RuneSelf {
				genCol++
				i++
				continue
			}
			r, size := utf8.DecodeRuneInString(segment[i:])
			if r >= 0x10000 {
				genCol += 2
			} else {
				genCol++
			}
			i += size
		}
	}

	genCursor := 0
	for _, span := range spans {
		if span.VirtualLength <= 0 {
			continue
		}
		vStart := clamp(span.VirtualStart, 0, len(generated))
		vEnd := clamp(span.VirtualStart+span.VirtualLength, vStart, len(generated))
		if vStart > genCursor {
			advanceGenerated(generated[genCursor:vStart])
		}
		genCursor = vEnd

		oStart := clamp(span.OriginalStart, 0, len(original))
		oLine, oCol := origPos.positionAt(oStart)

		if span.Kind == protocol.SpanMapKindVerbatim {
			emitVerbatimSpan(
				generated[vStart:vEnd],
				oLine,
				oCol,
				&genCol,
				emitSegment,
				emitNewline,
			)
		} else {
			// Atom or Alias: map each generated line inside the emitted output back
			// to the start of the originating macro block.
			emitAtomSpan(
				generated[vStart:vEnd],
				oLine,
				oCol,
				&genCol,
				emitSegment,
				emitNewline,
			)
		}
	}

	return &protocol.SourceMap{
		Version:        3,
		File:           source,
		Sources:        []string{source},
		SourcesContent: []string{original},
		Names:          []string{},
		Mappings:       mappings.String(),
	}
}

func emitVerbatimSpan(
	text string,
	origLine int,
	origCol int,
	genCol *int,
	emitSegment func(origLine, origCol int),
	emitNewline func(),
) {
	hasEmittedOnSpan := false
	inWhitespace := false

	for i := 0; i < len(text); {
		b := text[i]
		if b == '\r' || b == '\n' {
			if b == '\r' && i+1 < len(text) && text[i+1] == '\n' {
				i += 2
			} else {
				i++
			}
			emitNewline()
			origLine++
			origCol = 0
			hasEmittedOnSpan = false
			inWhitespace = false
			continue
		}

		isWS := b == ' ' || b == '\t'
		if !isWS && (!hasEmittedOnSpan || inWhitespace) {
			emitSegment(origLine, origCol)
			hasEmittedOnSpan = true
		}
		inWhitespace = isWS

		units, size := utf16Step(text[i:])
		*genCol += units
		origCol += units
		i += size
	}
}

func emitAtomSpan(
	text string,
	origLine int,
	origCol int,
	genCol *int,
	emitSegment func(origLine, origCol int),
	emitNewline func(),
) {
	hasEmittedOnLine := false

	for i := 0; i < len(text); {
		b := text[i]
		if b == '\r' || b == '\n' {
			if b == '\r' && i+1 < len(text) && text[i+1] == '\n' {
				i += 2
			} else {
				i++
			}
			emitNewline()
			hasEmittedOnLine = false
			continue
		}

		isWS := b == ' ' || b == '\t'
		if !hasEmittedOnLine && !isWS {
			emitSegment(origLine, origCol)
			hasEmittedOnLine = true
		}

		units, size := utf16Step(text[i:])
		*genCol += units
		i += size
	}
}

func utf16Step(s string) (utf16Units int, byteSize int) {
	b := s[0]
	if b < utf8.RuneSelf {
		return 1, 1
	}
	r, size := utf8.DecodeRuneInString(s)
	if r == utf8.RuneError && size == 1 {
		return 1, 1
	}
	if r >= 0x10000 {
		return 2, size
	}
	return 1, size
}

// lineCursor converts UTF-8 byte offsets in text to 0-based (line, utf16Col).
// It maintains a cursor so ascending lookups run in amortized O(1) time.
type lineCursor struct {
	text    string
	offset  int
	line    int
	col     int
}

func newLineCursor(text string) *lineCursor {
	return &lineCursor{text: text}
}

func (c *lineCursor) positionAt(target int) (line int, col int) {
	if target < 0 {
		target = 0
	}
	if target > len(c.text) {
		target = len(c.text)
	}
	if target < c.offset {
		c.offset = 0
		c.line = 0
		c.col = 0
	}

	i := c.offset
	l := c.line
	col = c.col
	for i < target {
		b := c.text[i]
		if b == '\r' {
			if i+1 < len(c.text) && c.text[i+1] == '\n' {
				if i+2 > target {
					// target points between \r and \n; stop before consuming \r\n.
					break
				}
				i += 2
			} else {
				i++
			}
			l++
			col = 0
			continue
		}
		if b == '\n' {
			i++
			l++
			col = 0
			continue
		}
		if b < utf8.RuneSelf {
			i++
			col++
			continue
		}
		r, size := utf8.DecodeRuneInString(c.text[i:target])
		if r == utf8.RuneError && size == 1 {
			i++
			col++
			continue
		}
		i += size
		if r >= 0x10000 {
			col += 2
		} else {
			col++
		}
	}

	c.offset = i
	c.line = l
	c.col = col
	return l, col
}

func encodeVLQ(out *strings.Builder, value int) {
	var vlq uint
	if value < 0 {
		vlq = (uint(-value) << 1) | 1
	} else {
		vlq = uint(value) << 1
	}
	for {
		digit := vlq & 0x1f
		vlq >>= 5
		if vlq > 0 {
			digit |= 0x20
		}
		out.WriteByte(vlqAlphabet[digit])
		if vlq == 0 {
			break
		}
	}
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
