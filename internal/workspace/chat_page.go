package workspace

import (
	"fmt"
	"slices"
)

// The offset is a tool page number in units of four or eight, not a count
// of records already delivered. Gap never discloses denied hits.
type lookupPage struct {
	Roster        rosterScope `json:"roster,omitzero"`
	Organizations int         `json:"organizations,omitempty"`
	Matches       string      `json:"matches,omitempty"`
	Single        string      `json:"single,omitempty"`
	Next          int         `json:"next,omitempty"`
	Gap           bool        `json:"gap,omitempty"`
}

func (p lookupPage) incomplete() bool { return p.Next != 0 || p.Gap }
func (p lookupPage) instruction() string {
	next := "end"
	if p.Next != 0 {
		next = fmt.Sprint(p.Next)
	}
	label := ""
	if p.Single != "" {
		label = " Source 1: " + p.Single + "."
	}
	return label + p.Matches + fmt.Sprintf(" Next offset=%s. Gap=%t (if true, disclose partial coverage and refine instead of repeating).", next, p.Gap)
}

func paged(scope string) bool {
	return scope == "history" || scope == "project" || scope == "workspace"
}

// pack consumes the longest fitting ordered prefix. A zero length on a
// fresh page means that item alone cannot fit. Skip it with a persistent
// gap and keep looking. Advertise a next page only if it can deliver data.
func packPage[T any](total, offset, step int, pack func(start int) ([]T, int, error)) ([]T, lookupPage, error) {
	var state lookupPage
	var selected []T
	for pos, page := offset%step, 0; pos < total; {
		items, n, err := pack(pos)
		if err != nil {
			return nil, state, err
		}
		if n == 0 {
			state.Gap = true
			pos++
			continue
		}
		if page > offset/step {
			if offset+step <= 100000 {
				state.Next = offset + step
			} else {
				state.Gap = true
			}
			break
		}
		if page == offset/step {
			selected = items
		}
		pos += n
		page++
	}
	return selected, state, nil
}

func historyPage(q ChatRequest, lookup modelLookup, parts []string, context []ChatExcerpt) ([]ChatExcerpt, lookupPage, error) {
	fixed, hits := context[:len(q.Inputs)], context[len(q.Inputs):]
	offset := lookup.Offset
	if lookup.Scope != "history" {
		offset = 0
	}
	page, state, err := packPage(len(hits), offset, 4, func(start int) ([]ChatExcerpt, int, error) {
		out := slices.Clone(fixed)
		left := 4096
		for _, hit := range hits[start:] {
			if len(out) >= len(fixed)+4 || len(out)+len(q.Sources) >= 32 || len(hit.Text) > left {
				break
			}
			next := append(out, hit)
			if _, e := lookupInput(q, lookup.Scope, parts, next); e != nil {
				break
			}
			out = next
			left -= len(hit.Text)
		}
		return out, len(out) - len(fixed), nil
	})
	if page == nil {
		page = fixed
	}
	return page, state, err
}
