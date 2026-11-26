package utf8

import "testing"

func TestOffsetConverter(t *testing.T) {
	// "a" (1B, 1u), "é" (2B, 1u), "€" (3B, 1u), "😀" (4B, 2u), "z" (1B, 1u)
	text := "aé€😀z"
	conv := NewOffsetConverter(text)

	cases := []struct {
		utf8Byte  int
		wantUTF16 int
	}{
		{0, 0},
		{1, 1},   // after 'a'
		{3, 2},   // after 'é'
		{6, 3},   // after '€'
		{10, 5},  // after '😀' (surrogate pair = 2 UTF-16 units)
		{11, 6},  // after 'z'
		{3, 2},   // backward jump resets cursor cleanly
		{99, 6},  // clamped to len
		{-5, 0},  // clamped to 0
	}

	for _, tc := range cases {
		if got := conv.UTF16Offset(tc.utf8Byte); got != tc.wantUTF16 {
			t.Errorf("UTF16Offset(%d) = %d, want %d", tc.utf8Byte, got, tc.wantUTF16)
		}
	}

	if got := conv.UTF16Length(6, 4); got != 2 {
		t.Errorf("UTF16Length(6, 4) for '😀' = %d, want 2", got)
	}
	if got := conv.UTF16Length(1, 9); got != 4 {
		t.Errorf("UTF16Length(1, 9) for 'é€😀' = %d, want 4", got)
	}
}
