package workspace

import (
	"context"
	"database/sql"
	"errors"
	"github.com/iiishop/CoDesk/internal/access"
	"strconv"
	"strings"
)

func catalogItems(ctx context.Context, tx *sql.Tx, c *DisclosureCatalog) (err error) {
	rows, e := tx.Query(`SELECT d.id,d.revision,v.title,NOT (EXISTS(SELECT 1 FROM object_version WHERE kind='document' AND object=d.id)
 OR EXISTS(SELECT 1 FROM agent_proposal WHERE result_kind='document' AND result_id=d.id)
 OR EXISTS(SELECT 1 FROM revision WHERE doc=d.id AND parser_rev LIKE 'vision:%')),1+(length(cast(body AS blob))-length(cast(replace(body,char(10,10),'') AS blob)))/2
 FROM document d JOIN (SELECT document_id,revision,title,replace(markdown,char(13,10),char(10)) body FROM document_revision) v
 ON d.id=v.document_id AND v.revision=d.revision WHERE d.deleted=0 ORDER BY d.id`)
	if e != nil {
		return e
	}
	defer func(r *sql.Rows) { err = errors.Join(err, r.Close()) }(rows)
	for rows.Next() {
		var id, label string
		var rev int64
		var n int
		var ok bool
		if e = rows.Scan(&id, &rev, &label, &ok, &n); e != nil {
			return e
		}
		c.Items = append(c.Items, AccessItem{access.Ref{Kind: "document", ID: id, Revision: rev}, label, false})
		for i := 1; i <= n; i++ {
			part := strconv.Itoa(i)
			c.Items = append(c.Items, AccessItem{access.Ref{Kind: "paragraph", ID: id, Revision: rev, Part: part}, label + " · 段落 " + part, ok})
		}
	}
	if e = rows.Err(); e != nil {
		return e
	}
	for _, spec := range resourceSpecs {
		rows, e = tx.Query("SELECT id,rev,part,label,fragment IS NOT NULL FROM (" + spec.rows() + ") ORDER BY id,part")
		if e != nil {
			return e
		}
		for rows.Next() {
			var item AccessItem
			item.Ref.Kind = spec.kind
			if e = rows.Scan(&item.Ref.ID, &item.Ref.Revision, &item.Ref.Part, &item.Label, &item.Selectable); e != nil {
				return errors.Join(e, rows.Close())
			}
			if item.Selectable && (spec.kind == "claim" || spec.kind == "commitment" || strings.HasPrefix(item.Ref.Part, "affiliation/") || strings.HasPrefix(item.Ref.Part, "alias/")) {
				node, err := spec.resolve(ctx, tx, item.Ref)
				if err != nil {
					return errors.Join(err, rows.Close())
				}
				item.Selectable = node.Load != nil
			}
			c.Items = append(c.Items, item)
		}
		if e = rows.Err(); e != nil {
			return e
		}
	}
	return nil
}
