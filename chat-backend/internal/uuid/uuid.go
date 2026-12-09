// Package uuid generates UUID version 7 identifiers (RFC 9562).
//
// v7 was chosen over the more common v4 for two reasons that matter to this
// application. The first 48 bits are a millisecond timestamp, so ids are
// lexicographically ordered by creation time: a primary-key index keeps its
// locality instead of scattering inserts across the whole B-tree the way random
// v4 ids do, and `ORDER BY id` is the same as `ORDER BY created` without a second
// column. The remaining 74 bits are random, which is what keeps an id from being
// guessable — the previous scheme was a nanosecond timestamp, so one id told you
// approximately when the row was written and the next id was trivial to predict.
//
// The timestamp bits are not a leak a caller has to work around: ids are only
// ever handed to a client that is already allowed to read the row.
package uuid

import (
	"crypto/rand"
	"encoding/binary"
	"time"
)

// New returns a v7 UUID as the canonical 36-character string, which is what the
// database columns (`uuid`) and the JSON payloads both carry.
//
// The layout is RFC 9562 §5.7: 48 bits of Unix milliseconds, a 4-bit version of
// 7, 12 bits of `rand_a`, a 2-bit variant of 0b10, and 62 bits of `rand_b`.
func New() string {
	return FromTime(time.Now())
}

// FromTime is New with an explicit instant. It exists so a row whose stored
// timestamp is known can be given an id that sorts with it, which is what lets a
// rewritten table keep its historical order.
func FromTime(at time.Time) string {
	var id [16]byte

	// Bytes 0-5: the millisecond timestamp, big-endian, so a byte comparison of
	// two ids compares their instants.
	millis := uint64(at.UnixMilli())
	id[0] = byte(millis >> 40)
	id[1] = byte(millis >> 32)
	id[2] = byte(millis >> 24)
	id[3] = byte(millis >> 16)
	id[4] = byte(millis >> 8)
	id[5] = byte(millis)

	// Bytes 6-15: version, variant, and 74 random bits.
	var random [10]byte
	if _, err := rand.Read(random[:]); err != nil {
		// crypto/rand cannot fail on the platforms this server runs on, and a
		// silently degraded id would be worse than no id: the row would collide
		// or become predictable. Panicking is the honest outcome.
		panic("uuid: crypto/rand failed: " + err.Error())
	}

	copy(id[6:], random[:])

	// Version 7 in the high nibble of byte 6.
	id[6] = (id[6] & 0x0f) | 0x70
	// RFC 4122 variant (0b10) in the high bits of byte 8.
	id[8] = (id[8] & 0x3f) | 0x80

	return format(id)
}

// format renders 16 bytes as the canonical lowercase 8-4-4-4-12 form.
func format(id [16]byte) string {
	var buf [36]byte

	hex := "0123456789abcdef"
	position := 0
	for index, b := range id {
		switch index {
		case 4, 6, 8, 10:
			buf[position] = '-'
			position++
		}
		buf[position] = hex[b>>4]
		buf[position+1] = hex[b&0x0f]
		position += 2
	}

	return string(buf[:])
}

// Timestamp recovers the instant encoded in a v7 id. It reports false for
// anything that is not a v7 uuid, so a caller can use ids of a different version
// without a separate check.
func Timestamp(id string) (time.Time, bool) {
	if len(id) != 36 || id[14] != '7' {
		return time.Time{}, false
	}

	var raw [16]byte
	position := 0
	for index := 0; index < 36; {
		if id[index] == '-' {
			index++
			continue
		}
		if position >= 16 {
			return time.Time{}, false
		}
		high, okHigh := fromHex(id[index])
		low, okLow := fromHex(id[index+1])
		if !okHigh || !okLow {
			return time.Time{}, false
		}
		raw[position] = high<<4 | low
		position++
		index += 2
	}

	millis := binary.BigEndian.Uint64(append([]byte{0, 0}, raw[0:6]...))
	return time.UnixMilli(int64(millis)).UTC(), true
}

// Valid reports whether id is a canonical uuid string of any version. It is used
// to reject a malformed identifier before it reaches a `uuid` column, where it
// would surface as an invalid-input error rather than as a validation failure.
func Valid(id string) bool {
	if len(id) != 36 {
		return false
	}

	for index := 0; index < 36; index++ {
		switch index {
		case 8, 13, 18, 23:
			if id[index] != '-' {
				return false
			}
		default:
			if _, ok := fromHex(id[index]); !ok {
				return false
			}
		}
	}

	return true
}

func fromHex(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}
