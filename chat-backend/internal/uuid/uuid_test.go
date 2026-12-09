package uuid

import (
	"strings"
	"testing"
	"time"
)

func TestNewHasVersionAndVariantBits(t *testing.T) {
	id := New()

	if len(id) != 36 {
		t.Fatalf("expected a 36-character uuid, got %q (%d)", id, len(id))
	}

	// Version nibble is the first character of the fourth group.
	if id[14] != '7' {
		t.Errorf("expected version 7, got %q", id[14])
	}

	// Variant nibble is the first character of the fifth group: 8, 9, a or b.
	switch id[19] {
	case '8', '9', 'a', 'b':
	default:
		t.Errorf("expected the RFC 4122 variant, got %q", id[19])
	}

	if strings.Count(id, "-") != 4 {
		t.Errorf("expected four dashes, got %q", id)
	}
}

// The whole reason for v7 over v4: ids written later must sort later, which is
// what keeps a primary-key index local to the end of the table.
func TestNewIsTimeOrdered(t *testing.T) {
	previous := New()

	for attempt := 0; attempt < 100; attempt++ {
		// Sleep just over a millisecond so the timestamp bits must advance; two
		// ids written inside the same millisecond may sort either way, which the
		// format allows.
		time.Sleep(2 * time.Millisecond)

		current := New()
		if current <= previous {
			t.Fatalf("ids are not ordered: %q came before %q", previous, current)
		}
		previous = current
	}
}

func TestFromTimeEncodesTheInstant(t *testing.T) {
	at := time.Date(2022, time.March, 4, 5, 6, 7, 80_000_000, time.UTC)

	id := FromTime(at)

	recovered, ok := Timestamp(id)
	if !ok {
		t.Fatalf("Timestamp rejected a v7 id: %q", id)
	}

	// The id carries millisecond precision, so the comparison is at that
	// resolution rather than at no resolution.
	if !recovered.Equal(at.Truncate(time.Millisecond)) {
		t.Errorf("expected %v, got %v", at.Truncate(time.Millisecond), recovered)
	}
}

func TestTimestampRejectsOtherValues(t *testing.T) {
	cases := []string{
		"",
		"not-a-uuid",
		"fc6e24c8-d580-4658-a30d-27c35a046ba5", // v4
		"fc6e24c8-d580-1658-a30d-27c35a046ba5", // v1
		"zzzzzzzz-zzzz-7zzz-azzz-zzzzzzzzzzzz", // v7 shape, not hex
	}

	for _, candidate := range cases {
		if _, ok := Timestamp(candidate); ok {
			t.Errorf("expected %q to be rejected", candidate)
		}
	}
}

func TestNewIsUnique(t *testing.T) {
	seen := make(map[string]struct{}, 5_000)

	for attempt := 0; attempt < 5_000; attempt++ {
		id := New()
		if _, exists := seen[id]; exists {
			t.Fatalf("duplicate id generated: %q", id)
		}
		seen[id] = struct{}{}
	}
}
