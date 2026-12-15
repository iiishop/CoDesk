package workspace

import (
	"strings"

	"github.com/iiishop/CoDesk/internal/store"
)

// Construct only from an explicit search parameter. Callers supply local
// or authorized fragments, never a conversation to infer intent from.
type factText struct {
	terms, pairs []string
}

func newFactText(term string) factText {
	return factText{strings.Fields(strings.ToLower(term)), strings.Fields(store.HanPairs(normalized(term)))}
}

func (q factText) all(text string) bool {
	for _, term := range q.terms {
		if !strings.Contains(text, term) {
			return false
		}
	}
	return len(q.terms) > 0
}

// Rank complete fragments before packing. A short value contained in a
// longer query is not by itself evidence for that query.
func (q factText) rank(body string) int {
	text := strings.ToLower(body)
	if q.all(text) {
		return 10000 + len(text)
	}
	return q.relevance(text)
}

// Equal matches retain chronological order for memory. Length only
// breaks ties for full fragment hits in the business index.
func (q factText) relevance(body string) int {
	text := normalized(body)
	score := 0
	for _, term := range q.terms {
		if strings.Contains(text, term) {
			score += 4
		}
	}
	for _, pair := range q.pairs {
		if strings.Contains(text, pair) {
			score += 2
		}
	}
	return score
}
