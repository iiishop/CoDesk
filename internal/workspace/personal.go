package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
)

const selfAlias = "self_name"

func (c *conversation) bindName(name string) error {
	if len(c.items) != 2 {
		return errClarify
	}
	i := &c.items[0]
	p := i.Profile
	if i.Kind != "entity" || i.Title != "本人" || p == nil || p.Kind != "person" || p.Bio != "" || len(p.Attributes)+len(p.Tags)+len(p.Contacts)+len(p.Affiliations) != 0 || c.items[1].Source == nil {
		return errClarify
	}
	p.Aliases = []Alias{{Text: name, Scope: selfAlias, Source: "chat"}}
	i.Reason = "请核对本人姓名「" + name + "」。确认后沿用本人档案，保留原任职及来源。"
	return nil
}

// For an explicit self introduction the host supplies the two review rows.
// Ignore model-supplied targets, aliases, roles and other profile fields.
func (c *conversation) proposeName() error {
	c.items = nil
	c.basis = &captureBasis{Actor: "本人", Event: "本人姓名核对"}

	_, err := c.propose(BatchItem{ID: "person", Kind: "entity", Title: "本人", Profile: &EntityDraft{Kind: "person"}})
	if err != nil {
		return err
	}
	_, err = c.propose(BatchItem{ID: "statement", Kind: "exchange", Title: "本人姓名核对", Participants: []string{"@person"}})
	return err
}

// A completed chat receipt proves that a turn happened, not that a proposed
// name is current. Follow review-only retries to the original task. Check the
// exact entity written by that batch, never another person with the same name.
// The live alias is a witness only; it is never injected into model input.
type nameEvidence struct {
	current   map[string]string
	originals map[string]access.Ref
	obsolete  []access.Ref
}

func nameEvidenceTx(tx *sql.Tx) (out nameEvidence, err error) {
	out.current = map[string]string{}
	out.originals = map[string]access.Ref{}
	rows, err := tx.Query(`WITH RECURSIVE turns(task,origin) AS (
 SELECT task,task FROM agent_chat_review WHERE previous IS NULL
 UNION ALL SELECT r.task,t.origin FROM turns t JOIN agent_chat_review r ON r.previous=t.task
 )
 SELECT coalesce(t.origin,r.task),m.id,coalesce(json_extract(c.ids,'$.nameHash'),''),coalesce(n.alias,'')
 FROM agent_chat_receipt r JOIN conversation_message m ON m.session_id=r.batch
 LEFT JOIN agent_context c ON c.task=r.task LEFT JOIN turns t ON t.task=r.task
 JOIN proposal_batch b ON b.id=r.batch
 LEFT JOIN object_version v ON b.state='applied' AND v.batch=b.id AND v.kind='entity' AND v.actor='desktop'
 LEFT JOIN entity p ON p.id=v.object AND p.deleted=0 AND p.redirect_to IS NULL AND p.kind='person' AND p.name='本人'
 LEFT JOIN entity_alias n ON n.entity_id=p.id AND n.scope='self_name' AND n.source='chat'
 WHERE r.state='completed' AND EXISTS(SELECT 1 FROM proposal_item i,json_each(i.payload,'$.profile.aliases') j WHERE i.batch=b.id AND json_extract(j.value,'$.scope')='self_name')`)
	if err != nil {
		return out, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		var task, id, body, alias string
		if err := rows.Scan(&task, &id, &body, &alias); err != nil {
			return out, err
		}
		if alias != "" && body == sum([]byte(alias)) {
			out.current[task] = alias
			out.originals[task] = access.Ref{Kind: "conversation_message", ID: id, Revision: 1}
		} else {
			out.obsolete = append(out.obsolete, access.Ref{Kind: "conversation_message", ID: id, Revision: 1})
		}
	}
	return out, rows.Err()
}

func checkNameReview(tx *sql.Tx, b Batch) error {
	for _, item := range b.Items {
		if item.Profile == nil {
			continue
		}
		for _, alias := range item.Profile.Aliases {
			if alias.Scope != selfAlias {
				continue
			}
			var body, raw string
			var selection chatSelection
			if err := tx.QueryRow("SELECT m.body,c.ids FROM conversation_message m JOIN agent_chat_receipt r ON r.batch=m.session_id JOIN agent_context c ON c.task=r.task WHERE m.session_id=?", b.ID).Scan(&body, &raw); err != nil {
				return ErrConflict
			}
			if item.Title != "本人" || item.Profile.Kind != "person" || alias.Source != "chat" || alias.Text == "" || !strings.Contains(body, alias.Text) || json.Unmarshal([]byte(raw), &selection) != nil || selection.NameHash != sum([]byte(alias.Text)) || selection.Topic != "introduce" && selection.Topic != "correct" {
				return ErrConflict
			}
		}
	}
	return nil
}
