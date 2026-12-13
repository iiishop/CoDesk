package access

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
)

// A document is a policy container. It has no whole-body loader: otherwise
// asking for the parent would expose restricted paragraphs and the title.
func document(ctx context.Context, tx *sql.Tx, r Ref) (Node, error) {
	var exists bool
	var current int64
	var deleted bool
	err := tx.QueryRowContext(ctx, `SELECT d.revision,d.deleted FROM document d JOIN document_revision v
 ON d.id=v.document_id WHERE d.id=? AND v.revision=?`, r.ID, r.Revision).Scan(&current, &deleted)
	if err != nil {
		return Node{}, err
	}
	if current > r.Revision || deleted {
		return Node{}, errRetired
	}
	if current != r.Revision {
		return Node{}, ErrRestricted
	}
	if r.Kind == "document" && r.Part == "" {
		return Node{}, nil
	}
	index, err := strconv.Atoi(r.Part)
	if r.Kind != "paragraph" || err != nil || index < 1 || strconv.Itoa(index) != r.Part {
		return Node{}, ErrRestricted
	}
	// Compute only the count in SQLite. No text crosses the adapter before authorization.
	err = tx.QueryRowContext(ctx, `WITH normalized(body) AS (
 SELECT replace(markdown,char(13,10),char(10)) FROM document_revision WHERE document_id=? AND revision=?
 ) SELECT ? <= 1+(length(cast(body AS blob))-length(cast(replace(body,char(10,10),'') AS blob)))/2 FROM normalized`, r.ID, r.Revision, index).Scan(&exists)
	if err != nil {
		return Node{}, err
	}
	if !exists {
		return Node{}, ErrRestricted
	}
	n := Node{Parent: &Ref{"document", r.ID, r.Revision, ""}}
	var hash string
	var derived bool
	err = tx.QueryRowContext(ctx, `SELECT coalesce((SELECT hash FROM revision WHERE doc=?1 AND rev=?2),''),
 EXISTS(SELECT 1 FROM object_version WHERE kind='document' AND object=?1)
 OR EXISTS(SELECT 1 FROM agent_proposal WHERE result_kind='document' AND result_id=?1)
 OR EXISTS(SELECT 1 FROM revision WHERE doc=?1 AND parser_rev LIKE 'vision:%')`, r.ID, r.Revision).Scan(&hash, &derived)
	if err != nil {
		return Node{}, err
	}
	if derived {
		return n, nil
	}
	if hash != "" {
		n.Sources = []Ref{{"attachment", r.ID, r.Revision, hash}}
	}
	n.Load = func() (string, error) {
		var body string
		if err := tx.QueryRowContext(ctx, "SELECT markdown FROM document_revision WHERE document_id=? AND revision=?", r.ID, r.Revision).Scan(&body); err != nil {
			return "", err
		}
		parts := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n\n")
		if index > len(parts) {
			return "", ErrRestricted
		}
		return parts[index-1], nil
	}
	return n, nil
}
