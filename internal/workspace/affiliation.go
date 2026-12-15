package workspace

import (
	"context"
	"database/sql"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
)

// The field is one current role, never a profile, note, or reporting
// relationship. The role and each endpoint name must be independently
// usable. The same edges are traversed on dispatch and canvas commit.
func (spec resourceSpec) affiliationNode(ctx context.Context, tx *sql.Tx, r access.Ref, n access.Node) (access.Node, error) {
	load := n.Load
	n.Load = nil
	var person, org, team Ref
	var from, to string
	err := tx.QueryRowContext(ctx, `SELECT p.id,p.revision,o.id,o.revision,coalesce(d.id,''),coalesce(d.revision,0),a.valid_from,a.valid_to
 FROM entity_affiliation a JOIN entity p ON p.id=a.entity_id JOIN entity o ON o.id=a.organization_id
 LEFT JOIN entity d ON d.id=a.department_id AND d.kind='team' AND d.organization_id=o.id AND d.deleted=0 AND d.redirect_to IS NULL
 WHERE a.rowid=? AND p.id=? AND p.revision=? AND p.kind='person' AND a.is_current=1
 AND o.kind='organization' AND o.deleted=0 AND o.redirect_to IS NULL AND (a.department_id IS NULL OR d.id IS NOT NULL)`,
		strings.TrimPrefix(r.Part, "affiliation/"), r.ID, r.Revision).Scan(&person.ID, &person.Revision, &org.ID, &org.Revision, &team.ID, &team.Revision, &from, &to)
	if err == sql.ErrNoRows {
		return n, nil
	}
	if err != nil {
		return n, err
	}
	if !access.CurrentTerm(time.Now(), from, to) {
		return n, nil
	}
	n.Sources = []access.Ref{nameRef(person), nameRef(org)}
	if team.ID != "" {
		n.Sources = append(n.Sources, nameRef(team))
	}
	for _, key := range n.Sources {
		endpoint, e := spec.resolve(ctx, tx, key)
		if e != nil {
			return n, e
		}
		if endpoint.Load == nil {
			return n, nil
		}
	}
	n.Load = load
	return n, nil
}
