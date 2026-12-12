package workspace

import (
	"database/sql"
	"errors"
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

func (s *Service) Search(query string) ([]SearchHit, error) {
	return s.search(query, true)
}

// Profile fields are searchable locally. Model tools retain name/alias
// matches only, and never receive an entity body as an implicit snippet.
func (s *Service) search(query string, includeProfiles bool) ([]SearchHit, error) {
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
		rows, err := tx.QueryContext(s.ctx, canonicalCTE+` SELECT e.id,e.revision,e.name FROM entity e
			WHERE e.deleted=0 AND e.redirect_to IS NULL AND e.id IN (
			  SELECT c.canonical FROM canonical c JOIN entity_alias a ON a.entity_id=c.original
			  WHERE a.folded>=? AND a.folded<? AND (a.valid_from='' OR a.valid_from<=?) AND (a.valid_to='' OR a.valid_to>?)
			) ORDER BY EXISTS(SELECT 1 FROM canonical c JOIN entity_alias a ON a.entity_id=c.original
			  WHERE c.canonical=e.id AND a.folded=? AND (a.valid_from='' OR a.valid_from<=?) AND (a.valid_to='' OR a.valid_to>?)) DESC,
			  e.name,e.id LIMIT 25`, strings.ToLower(q), strings.ToLower(q)+"\U0010ffff", now(), now(), strings.ToLower(q), now(), now())
		if err != nil {
			return err
		}
		aliases, err := collect(rows, func(row *sql.Rows) (hit SearchHit, err error) {
			hit.Ref.Kind = "entity"
			err = row.Scan(&hit.Ref.ID, &hit.Ref.Revision, &hit.Title)
			return
		})
		if err != nil {
			return err
		}
		for _, hit := range aliases {
			hits = append(hits, hit)
			seen[hit.Ref.ID] = true
		}
		var results *sql.Rows
		switch utf8.RuneCountInString(q) {
		case 1:
			if !includeProfiles {
				return nil
			}
			// Trigrams and Han pairs cannot represent a single-character tag.
			results, err = tx.QueryContext(s.ctx, `SELECT 'entity',e.id,e.revision,e.name,t.tag
                FROM entity_tag t JOIN entity e ON e.id=t.entity_id
                WHERE t.tag=? COLLATE NOCASE AND e.deleted=0 AND e.redirect_to IS NULL
                ORDER BY e.name,e.id LIMIT 50`, q)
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
			if !includeProfiles && hit.Ref.Kind == "entity" {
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
