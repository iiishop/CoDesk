package workspace

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/store"
)

// Resolve local labels at the current revision. A historic event is not a
// license to read an earlier snapshot, the provider key or execution data.
const activityRows = `SELECT e.id,e.revision,e.occurred_at,e.outcome,e.kind,e.schema_version,
 e.subject_type,e.subject_id,
 coalesce(w.id,c.id,x.id,b.id,''),coalesce(w.revision,c.revision,x.revision,b.rev,0),
 coalesce(w.title,c.body,x.title,''),ew.item IS NOT NULL,
 coalesce(t.reason_code,''),coalesce(s.snapshot,''),coalesce(s.slot,'')
 FROM local_event e
 LEFT JOIN schedule s ON e.subject_type='assignment' AND s.source_key=e.source_key AND s.subject_id=e.subject_id AND s.revision=e.revision AND s.rule_id=e.kind
 LEFT JOIN event_work ew ON ew.source_key=e.source_key AND e.subject_type='external'
 LEFT JOIN work_item w ON w.deleted=0 AND w.id=CASE
 WHEN e.subject_type='work_item' OR (e.subject_type='assignment' AND e.kind='reminder') THEN e.subject_id
 WHEN e.subject_type='external' THEN ew.item END
 LEFT JOIN commitment c ON e.subject_type='commitment' AND c.id=e.subject_id AND c.deleted=0
 LEFT JOIN exchange x ON e.subject_type='exchange' AND x.id=e.subject_id AND x.deleted=0
 LEFT JOIN proposal_batch b ON e.subject_type='proposal_batch' AND b.id=e.subject_id
 LEFT JOIN event_trace t ON t.id=(SELECT min(r.id) FROM event_trace r WHERE r.event_id=e.id AND r.target_type='rule')
 WHERE e.workspace='local' AND (
 (e.provider_id='local' AND e.subject_type<>'external') OR
 (e.subject_type='external' AND e.provider_id<>'local' AND EXISTS
 (SELECT 1 FROM event_cursor a WHERE a.subject_id=e.subject_id AND a.authorized=1 AND a.seq=e.revision)))
 ORDER BY e.id`

var activityStates = map[string]string{"triggered": "已触发", "merged": "已合并", "failed": "失败", "skipped": "已跳过", "applied": "已采纳", "rejected": "已拒绝", "reverted": "已撤销", "conflicted": "有冲突"}

type activityEntry struct {
	hit  ChatHit
	text string
	gap  bool
}

func searchActivity(tx *sql.Tx, q ChatQuery, proof string, can func(access.Ref) bool, has func(string) bool, emit func(ChatHit, string, bool)) (err error) {
	rows, err := tx.Query(activityRows)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	entries := map[string]activityEntry{}
	for rows.Next() {
		var kind, subject, id, label, reason, stamp, slot string
		var version int
		var linked bool
		var anchor access.Ref
		h := ChatHit{Ref: access.Ref{Kind: "event"}}
		if err := rows.Scan(&h.Ref.ID, &h.Ref.Revision, &h.At, &h.State, &kind, &version, &subject, &id, &anchor.ID, &anchor.Revision, &label, &linked, &reason, &stamp, &slot); err != nil {
			return err
		}
		if excluded(q.Excluded, h.Ref) {
			continue
		}
		h.Title = store.EventTitle(kind)
		anchor.Kind = subject
		switch subject {
		case "external":
			if linked && anchor.ID == "" {
				continue
			}
			anchor.Kind = "work_item"
		case "assignment":
			if kind == "reminder" && (stamp != proof || anchor.ID == "" || anchor.Revision != h.Ref.Revision) {
				continue
			}
			if kind != "reminder" && kind != "brief" {
				continue
			}
			label, err = reminderLabels(tx, h.Ref.ID, id, slot, kind, proof, can)
			if err != nil {
				return err
			}
			if label == "" {
				continue
			}
			anchor.Kind = "work_item"
		case "work_item", "commitment", "exchange":
			if anchor.ID == "" {
				continue
			}
		case "proposal_batch":
			if anchor.ID == "" || excluded(q.Excluded, anchor) {
				continue
			}
			anchor.Kind = "workbench"
			if strings.HasPrefix(kind, "batch.") && activityStates[strings.TrimPrefix(kind, "batch.")] != "" {
				h.Title = "审批批次 · " + activityStates[strings.TrimPrefix(kind, "batch.")]
			}
		case "channel":
			if id != "native" || kind != "notification" {
				continue
			}
		default:
			continue
		}
		if anchor.ID != "" {
			if anchor.Kind == "work_item" && !can(access.Ref{Kind: "work_field", ID: anchor.ID, Revision: anchor.Revision, Part: "title"}) {
				continue
			}
			if anchor.Kind != "workbench" && !can(anchor) {
				continue
			}
			h.Anchor = &anchor
		}
		gap := version != 1 || h.Title == "" || activityStates[h.State] == ""
		body := ""
		if !gap {
			body = h.Title + " · " + activityStates[h.State]
			if label != "" {
				body += "\n当前来源 · " + label
			}
			if msg := store.EventReason(reason); msg != "" {
				body += "\n" + msg
			}
		}
		if has("event") {
			emit(h, body, gap)
		}
		if has("inbox") {
			entries[h.Ref.ID] = activityEntry{h, body, gap}
		}
	}
	if err := rows.Err(); err != nil || !has("inbox") {
		return err
	}
	return searchInbox(tx, entries, emit)
}

// Reconstruct only live, readable condition labels. A brief carries
// per-condition proofs, while a single reminder stores its proof in schedule.
func reminderLabels(tx *sql.Tx, event, id, slot, kind, proof string, can func(access.Ref) bool) (out string, err error) {
	const fields = `SELECT w.id,w.revision,w.title,f.condition,f.part,f.identity,`
	const facts = ` FROM reminder_facts f JOIN work_item w ON w.id=f.work AND w.revision=f.revision AND w.deleted=0 `
	query := fields + `''` + facts + ` WHERE f.work=? AND f.condition=? ORDER BY f.part`
	args := []any{id, slot}
	if kind == "brief" {
		query = fields + `r.value->>'$.proof'` + facts + ` JOIN personal_brief p ON p.event_id=? JOIN json_each(p.refs) r
 ON w.id=r.value->>'$.workId' AND w.revision=r.value->>'$.revision' AND f.condition=r.value->>'$.condition'
 AND f.part=r.value->>'$.part' AND f.evidence=r.value->>'$.evidence' ORDER BY w.id,f.condition,f.part`
		args = []any{event}
	}
	rows, err := tx.Query(query, args...)
	if err != nil {
		return "", err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	var labels []string
	for rows.Next() {
		ref := access.Ref{Kind: "work_item"}
		var title, condition, part, identity, saved string
		if err := rows.Scan(&ref.ID, &ref.Revision, &title, &condition, &part, &identity, &saved); err != nil {
			return "", err
		}
		if kind == "brief" && saved != store.EventKey(store.ReminderToken(ref.ID, condition, part, identity), proof) {
			continue
		}
		msg := store.ReminderMessage(condition)
		if can(ref) && can(access.Ref{Kind: "work_field", ID: ref.ID, Revision: ref.Revision, Part: "title"}) && can(access.Ref{Kind: msg.Kind, ID: ref.ID, Revision: ref.Revision, Part: part}) {
			labels = append(labels, title+" · "+msg.Reason+" · "+msg.Next)
			if kind == "reminder" {
				break
			}
		}
	}
	return strings.Join(labels, "、"), rows.Err()
}

// Follow Inbox's closed top-level rows, rebuilding each aggregate solely
// from readable leaves. Never use the unfiltered stored count or effect key.
func searchInbox(tx *sql.Tx, entries map[string]activityEntry, emit func(ChatHit, string, bool)) (err error) {
	rows, err := tx.Query(`SELECT p.effect_key,p.created_at,p.read_at,c.event_id
 FROM inbox c JOIN event_batch child ON c.batch_id=child.id AND child.closed=1
 JOIN inbox p ON p.effect_key=coalesce(nullif(c.summary_id,''),c.effect_key)
 JOIN event_batch b ON p.batch_id=b.id AND b.closed=1
 WHERE p.summary_id='' AND c.event_id IS NOT NULL AND (c.summary_id='' OR p.event_id IS NULL)
 ORDER BY p.effect_key,c.event_id`)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	var h ChatHit
	var texts, keys []string
	var gap bool
	flush := func() {
		if len(texts) == 0 && !gap {
			return
		}
		if len(texts) > 1 {
			h.Title = fmt.Sprintf("你有 %d 条新提醒", len(texts))
			h.Anchor = nil
		}
		h.Ref.Part = sum([]byte(strings.Join(keys, "\x00")))
		emit(h, strings.Join(texts, "\n"), gap)
	}
	for rows.Next() {
		var key, event string
		var at, read int64
		if err := rows.Scan(&key, &at, &read, &event); err != nil {
			return err
		}
		entry, ok := entries[event]
		if !ok {
			continue
		}
		id := sum([]byte(key))
		if id != h.Ref.ID {
			flush()
			texts, keys, gap = nil, nil, false
			h = ChatHit{Ref: access.Ref{Kind: "inbox", ID: id, Revision: 1}, State: "unread", At: at}
			if read != 0 {
				h.State = "read"
			}
		}
		if entry.gap {
			gap = true
			continue
		}
		h.Title, h.Anchor = entry.hit.Title, entry.hit.Anchor
		texts = append(texts, entry.text)
		keys = append(keys, event)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	flush()
	return nil
}
