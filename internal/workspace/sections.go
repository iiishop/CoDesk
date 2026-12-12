package workspace

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// The embedding endpoint has no required tokenizer. Count each UTF-8 byte
// against the budget, keeping original offsets even when a row must split.
const (
	target    = 400
	hardLimit = 600
	overlap   = 50
)

var marker = regexp.MustCompile(`^(?:#{1,6}[ \t]+[^\n]+|\[p[0-9]+ |\[(?:ppt/slides/slide|xl/worksheets/sheet)[0-9]+\.xml\])`)

func sections(text, title string, emit func(string, int, int) error) error {
	section := title
	base := 0
	fence := ""
	for pos, line := 0, ""; pos < len(text); pos += len(line) {
		n := strings.IndexByte(text[pos:], '\n')
		if n < 0 {
			line = text[pos:]
		} else {
			line = text[pos : pos+n+1]
		}
		if fence != "" {
			if strings.HasPrefix(line, fence) {
				fence = ""
			}
			continue
		}
		if strings.HasPrefix(line, "~~~") || strings.HasPrefix(line, "```") {
			fence = line[:3]
			continue
		}
		label := strings.TrimSpace(marker.FindString(line))
		if label == "" {
			continue
		}
		page := strings.HasPrefix(label, "[p") && !strings.HasPrefix(label, "[ppt")
		if page {
			label += "]"
			if label == section {
				continue
			}
		}
		if e := rowGroups(text, section, base, pos, emit); e != nil {
			return e
		}
		base = pos
		section = truncate(label, 256)
	}
	return rowGroups(text, section, base, len(text), emit)
}
func rowGroups(text, section string, start, limit int, emit func(string, int, int) error) error {
	for start < limit {
		end := start + len(truncate(text[start:limit], target))
		if end < limit {
			// Group complete rows. A final row may use the remaining hard budget.
			if limit-start <= hardLimit {
				end = limit
			} else if n := strings.LastIndexByte(text[start:end], '\n'); n >= 0 {
				end = start + n + 1
			} else if n := strings.IndexByte(text[end:start+hardLimit], '\n'); n >= 0 {
				end += n + 1
			}
		}
		if e := emit(section, start, end); e != nil {
			return e
		}
		if end == limit {
			return nil
		}
		next := end - overlap
		if text[end-1] == '\n' {
			// Only overlap whole rows. Never repeat the entire group.
			if next <= start {
				next = end
			} else if text[next-1] != '\n' {
				next += strings.IndexByte(text[next:end], '\n') + 1
			}
			if next < end && strings.IndexByte(text[end:min(limit, next+target)], '\n') < 0 {
				next = end
			}
		} else {
			for !utf8.RuneStart(text[next]) {
				next++
			}
		}
		start = next
	}
	return nil
}
