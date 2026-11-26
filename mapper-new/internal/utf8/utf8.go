package utf8

import "unicode/utf8"

// OffsetConverter converts UTF-8 byte offsets in a string to UTF-16 code unit
// offsets. It keeps a cursor so ascending queries run in amortized O(1) time.
type OffsetConverter struct {
	text       string
	utf8Pos    int
	utf16Units int
}

// NewOffsetConverter creates an OffsetConverter for text.
func NewOffsetConverter(text string) *OffsetConverter {
	return &OffsetConverter{text: text}
}

// UTF16Offset converts a UTF-8 byte offset to a UTF-16 code unit offset.
func (c *OffsetConverter) UTF16Offset(utf8Offset int) int {
	if utf8Offset < 0 {
		utf8Offset = 0
	}
	if utf8Offset > len(c.text) {
		utf8Offset = len(c.text)
	}
	if utf8Offset < c.utf8Pos {
		c.utf8Pos = 0
		c.utf16Units = 0
	}

	pos := c.utf8Pos
	units := c.utf16Units
	for pos < utf8Offset {
		b := c.text[pos]
		if b < utf8.RuneSelf {
			pos++
			units++
			continue
		}
		r, size := utf8.DecodeRuneInString(c.text[pos:utf8Offset])
		if r == utf8.RuneError && size == 1 {
			// Invalid byte maps to U+FFFD (1 UTF-16 code unit).
			pos++
			units++
			continue
		}
		pos += size
		if r >= 0x10000 {
			units += 2
		} else {
			units++
		}
	}

	c.utf8Pos = pos
	c.utf16Units = units
	return units
}

// UTF16Length converts a UTF-8 byte span [utf8Start, utf8Start+utf8Length) to
// its length in UTF-16 code units.
func (c *OffsetConverter) UTF16Length(utf8Start, utf8Length int) int {
	start := c.UTF16Offset(utf8Start)
	return c.UTF16Offset(utf8Start+utf8Length) - start
}
