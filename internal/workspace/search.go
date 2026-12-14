package workspace

import (
	"database/sql"
	"errors"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/store"
	"strings"
	"unicode/utf8"
)

type SearchHit struct {
	Ref     Ref    `json:"ref"`
	Title   string `json:"title"`
	Snippet string `json:"snippet"`
}

func (s *Service) refreshIndex(tx *sql.Tx, ref Ref) error {
	if err := store.RefreshPairs(tx, ref.Kind, ref.ID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(s.ctx, "DELETE FROM business_fts WHERE kind=? AND id=?", ref.Kind, ref.ID); err != nil {
		return err
	}
	_, err := tx.ExecContext(s.ctx, `INSERT INTO business_fts(kind,id,title,body)
		SELECT kind,id,title,body FROM search_projection WHERE kind=? AND id=?`, ref.Kind, ref.ID)
	return err
}

func (s *Service) RebuildSearch() error {
	return s.transaction(func(tx *sql.Tx) error {
		if err := store.RefreshPairs(tx, "", ""); err != nil {
			return err
		}
		if _, err := tx.ExecContext(s.ctx, "DELETE FROM business_fts"); err != nil {
			return err
		}
		_, err := tx.ExecContext(s.ctx, "INSERT INTO business_fts(kind,id,title,body) SELECT kind,id,title,body FROM search_projection")
		return err
	})
}

// Match search_projection for default results. Keep the underlying rows
// available for explicit state filters and opening their exact locators.
func (h ChatHit) defaultCandidate() bool {
	return h.State != "cancelled" || (h.Ref.Kind != "work_item" && h.Ref.Kind != "commitment")
}

func (s *Service) Search(query string) ([]SearchHit, error) {
	q := strings.TrimSpace(query)
	if len(q) > 256 || !utf8.ValidString(q) || strings.ContainsRune(q, 0) {
		return nil, errors.New("invalid search query")
	}
	hits := make([]SearchHit, 0)
	if q == "" {
		return hits, nil
	}
	match := newFactText(q)
	err := s.transaction(func(tx *sql.Tx) error {
		can, _, err := access.New(s.db, adapters()).Decisions().LocalReaderTx(s.ctx, tx, func(access.Ref) bool { return false })
		if err != nil {
			return err
		}
		// Reference pickers consume the complete owner-visible subset of global search.
		for _, p := range chatProjections {
			switch p.kind {
			case "entity", "exchange", "document", "commitment", "work_item":
			default:
				continue
			}
			if err := p.scan(tx, can, q, func(h ChatHit, body string, _ bool) {
				if !h.defaultCandidate() || !h.identityMatch && !match.all(strings.ToLower(h.Title+" "+body)) {
					return
				}
				hits = append(hits, SearchHit{Ref: Ref{Kind: h.Ref.Kind, ID: h.Ref.ID, Revision: h.Ref.Revision}, Title: h.Title, Snippet: match.snippet(body)})
			}); err != nil {
				return err
			}
		}
		return nil
	})
	return hits, err
}

// Legacy model tools retain their bounded index and name-only entity hits.
func (s *Service) searchEvidence(query string) ([]SearchHit, error) {
	q := strings.TrimSpace(query)
	if len(q) > 256 || !utf8.ValidString(q) || strings.ContainsRune(q, 0) {
		return nil, errors.New("invalid search query")
	}
	hits := make([]SearchHit, 0)
	if q == "" {
		return hits, nil
	}
	seen := make(map[string]bool)
	err := s.transaction(func(tx *sql.Tx) error {
		matches, err := identities(tx, q, nil, false, factAccess{owner: true})
		if err != nil {
			return err
		}
		for _, m := range matches {
			hits = append(hits, SearchHit{Ref: m.entity.Ref, Title: m.entity.Name})
			seen[m.entity.Ref.ID] = true
			if len(hits) == 50 {
				return nil
			}
		}
		var results *sql.Rows
		switch utf8.RuneCountInString(q) {
		case 1:
			return nil
		case 2:
			if store.HanPairs(q) != "" {
				results, err = tx.QueryContext(s.ctx, `SELECT p.kind,p.id,p.revision,p.title,substr(p.body,max(1,instr(p.body,?)-24),96) FROM business_pair b JOIN search_projection p ON b.kind=p.kind AND b.id=p.id WHERE business_pair MATCH ? ORDER BY rank,p.kind,p.id LIMIT 50`, q, q)
				break
			}
			results, err = tx.QueryContext(s.ctx, `SELECT kind,id,revision,title,
				substr(body,max(1,instr(lower(body),lower(?))-24),96) FROM search_projection
				WHERE instr(lower(title),lower(?))>0 OR instr(lower(body),lower(?))>0 ORDER BY kind,id LIMIT 50`, q, q, q)
		default:
			phrase := `"` + strings.ReplaceAll(q, `"`, `""`) + `"`
			results, err = tx.QueryContext(s.ctx, `SELECT p.kind,p.id,p.revision,p.title,snippet(business_fts,3,'','','…',20)
				FROM business_fts JOIN search_projection p ON p.kind=business_fts.kind AND p.id=business_fts.id
				WHERE business_fts MATCH ? ORDER BY rank,p.kind,p.id LIMIT 50`, phrase)
		}
		if err != nil {
			return err
		}
		found, err := collect(results, func(row *sql.Rows) (hit SearchHit, err error) {
			err = row.Scan(&hit.Ref.Kind, &hit.Ref.ID, &hit.Ref.Revision, &hit.Title, &hit.Snippet)
			return
		})
		if err != nil {
			return err
		}
		for _, hit := range found {
			if hit.Ref.Kind == "entity" {
				if !strings.Contains(strings.ToLower(hit.Title), strings.ToLower(q)) {
					continue
				}
				hit.Snippet = ""
			}
			if !seen[hit.Ref.ID] && len(hits) < 50 {
				hits = append(hits, hit)
			}
		}
		return nil
	})
	return hits, err
}
