package workspace

import (
	"database/sql"
	"errors"
	"maps"
	"math"
	"slices"
)

// Expand lexical hits using only already-authorized local embeddings. A tool
// query never triggers a second provider or a background embedding request.
type AgentEvidence struct {
	Mode      string      `json:"mode"`
	Citations []Citation  `json:"citations"`
	Objects   []SearchHit `json:"objects"`
}

func (s *Service) AgentEvidence(query string) (out AgentEvidence, err error) {
	if !required(query, 256) {
		return out, ErrConflict
	}
	out.Mode = "keyword"
	out.Objects, err = s.searchEvidence(query)
	if err != nil {
		return
	}
	if len(out.Objects) > 5 {
		out.Objects = out.Objects[:5]
	}
	for j := range out.Objects {
		h := &out.Objects[j]
		h.Snippet = truncate(h.Snippet, 320)
		h.Title = truncate(h.Title, 128)
	}
	records, e := s.ListRecords(RecordFilter{Query: query})
	if e != nil {
		return out, e
	}
	for _, i := range records[:min(len(records), 3)] {
		out.Objects = append(out.Objects, SearchHit{Ref{"knowledge_record", i.ID, i.Base}, i.Title, truncate(i.Body, 320)})
	}
	claims, e := browse(s, `SELECT c.id,c.revision,substr(a.name||' '||c.predicate,1,128),
 substr(coalesce(b.name,c.value),1,192)||' '||c.layer||' valid='||c.valid_from||'..'||coalesce(nullif(c.closed_valid_to,''),c.valid_to)||' recorded='||c.recorded_at||' '||c.changed_status
 FROM claim c JOIN entity a ON c.subject_id=a.id LEFT JOIN entity b ON c.object_id=b.id
 WHERE c.deleted=0 AND c.status='confirmed' AND a.deleted=0 AND (c.object_id IS NULL OR b.deleted=0)
 AND instr(lower(a.name||' '||c.predicate||' '||coalesce(b.name,c.value)),lower(?))
 ORDER BY c.recorded_at DESC,c.id LIMIT 4`, func(r *sql.Rows) (x SearchHit, e error) {
		x.Ref.Kind = "claim"
		e = r.Scan(&x.Ref.ID, &x.Ref.Revision, &x.Title, &x.Snippet)
		return
	}, query)
	if e != nil {
		return out, e
	}
	out.Objects = append(out.Objects, claims...)
	events, e := browse(s, `SELECT id,revision,kind,subject_type||' '||subject_id FROM local_event WHERE instr(kind,?1) OR instr(subject_id,?1) ORDER BY occurred_at DESC LIMIT 2`, func(r *sql.Rows) (x SearchHit, e error) {
		x.Ref.Kind = "local_event"
		e = r.Scan(&x.Ref.ID, &x.Ref.Revision, &x.Title, &x.Snippet)
		return
	}, query)
	if e != nil {
		return out, e
	}
	out.Objects = append(out.Objects, events...)
	err = s.readRecall(func(r *recallRead) error {
		hits, _, e := r.recall(query, math.MaxInt64, "", "", nil)
		if e != nil {
			return e
		}
		var seed string
		seen := map[string]bool{}
		for _, i := range records[:min(len(records), 3)] {
			for _, key := range slices.Sorted(maps.Keys(i.Values)) {
				v := i.Values[key]
				if seen[v.Chunk] || len(out.Citations) >= 4 {
					continue
				}
				c, e := readCitation(r.tx.QueryRow("SELECT "+columns+" FROM current_chunk c WHERE c.id=?", v.Chunk))
				if errors.Is(e, sql.ErrNoRows) {
					continue
				}
				if e != nil {
					return e
				}
				if c.QuoteHash != v.Hash {
					return ErrConflict
				}
				seen[c.ID] = true
				out.Citations = append(out.Citations, c)
			}
		}
		if len(hits) > 0 {
			seed = hits[0].QuoteHash
		} else if len(out.Citations) > 0 {
			seed = out.Citations[0].QuoteHash
		}
		if seed != "" {
			var space string
			var vector []byte
			e = r.tx.QueryRow("SELECT space_id,vector FROM embedding WHERE input_hash=? AND space_id=(SELECT value FROM settings WHERE key='embedding.active')", seed).Scan(&space, &vector)
			if e == nil {
				hits, _, e = r.recall(query, math.MaxInt64, "", space, vector)
				if e != nil {
					return e
				}
				out.Mode = "hybrid"
			} else if !errors.Is(e, sql.ErrNoRows) {
				return e
			}
		}
		for _, c := range hits {
			if !seen[c.ID] && len(out.Citations) < 8 {
				out.Citations = append(out.Citations, c)
			}
		}
		return nil
	})
	return
}

func checkEvidence(tx *sql.Tx, e AgentEvidence) error {
	for _, c := range e.Citations {
		current, err := readCitation(tx.QueryRow("SELECT "+columns+" FROM current_chunk c WHERE c.id=?", c.ID))
		if err != nil || current.QuoteHash != c.QuoteHash || current.Doc != c.Doc || current.Rev != c.Rev {
			return ErrConflict
		}
	}
	for _, obj := range e.Objects {
		if err := checkReference(tx, obj.Ref); err != nil {
			return err
		}
	}
	return nil
}
func CheckEvidence(s *Service, e AgentEvidence) error {
	return s.readRecall(func(r *recallRead) error { return checkEvidence(r.tx, e) })
}
