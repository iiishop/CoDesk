package workspace

import (
	"database/sql"

	"github.com/iiishop/CoDesk/internal/access"
)

type drawingRole struct {
	Employment   access.Ref
	Organization access.Ref
	Title        string
}

func (r drawingRole) person() access.Ref {
	ref := r.Employment
	ref.Part = "name"
	return ref
}

// Retired fields cannot be read from history. For a verified replacement
// only, check the live successors of the two fields owned by this node.
// Never change the receipt, other tasks, or unrelated evidence in the task.
func roleTransitions(tx *sql.Tx, board string, pending []drawingBinding) (map[string]map[access.Ref]access.Ref, error) {
	origins, err := boardOrigins(tx, "", "", board)
	if err != nil {
		return nil, err
	}
	type step struct {
		task    string
		binding drawingBinding
	}
	chains := map[string][]step{}
	for _, o := range append(origins, drawingOrigin{Bindings: pending}) {
		for _, b := range o.Bindings {
			if b.Role == nil {
				continue
			}
			chain := chains[b.ID]
			if b.Replaces != nil {
				if len(chain) == 0 || b.Source == nil || *b.Source != b.Role.person() {
					return nil, access.ErrRestricted
				}
				prev := chain[len(chain)-1].binding
				if *prev.Role != *b.Replaces || prev.Parent != b.Parent || prev.Role.Organization != b.Role.Organization || prev.Source.ID != b.Source.ID || prev.Source.Revision >= b.Source.Revision {
					return nil, access.ErrRestricted
				}
			} else if len(chain) > 0 {
				return nil, access.ErrRestricted
			}
			chains[b.ID] = append(chain, step{o.Task, b})
		}
	}
	updates := map[string]map[access.Ref]access.Ref{}
	for id, chain := range chains {
		if len(chain) < 2 {
			continue
		}
		latest := chain[len(chain)-1]
		live := latest.binding
		if latest.task == "" {
			live = chain[len(chain)-2].binding
		}
		var matches bool
		err = tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM canvas_element WHERE canvas_id=? AND id=? AND body->>'$.parentId'=? AND coalesce(body->>'$.role','')=?)`, board, id, live.Parent, live.Role.Title).Scan(&matches)
		if err != nil {
			return nil, err
		}
		if !matches {
			return nil, access.ErrRestricted
		}
		for _, old := range chain[:len(chain)-1] {
			if updates[old.task] == nil {
				updates[old.task] = map[access.Ref]access.Ref{}
			}
			updates[old.task][*old.binding.Source] = *latest.binding.Source
			updates[old.task][old.binding.Role.Employment] = latest.binding.Role.Employment
		}
	}
	return updates, nil
}
