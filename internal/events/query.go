package events

import (
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/iiishop/CoDesk/internal/events/journal"
)

type Event struct {
	WorkItemID    string `json:"workItemId"`
	Title         string `json:"title"`
	SourceKey     string `json:"sourceKey"`
	SchemaVersion int64  `json:"schemaVersion"`
	ID            string `json:"id"`
	ProviderID    string `json:"providerId"`
	SourceType    string `json:"sourceType"`
	Kind          string `json:"kind"`
	SubjectType   string `json:"subjectType"`
	SubjectID     string `json:"subjectId"`
	Revision      int64  `json:"revision"`
	Snapshot      string `json:"snapshot"`
	OccurredAt    int64  `json:"occurredAt"`
	ReceivedAt    int64  `json:"receivedAt"`
	Outcome       string `json:"outcome"`
}
type Filter struct {
	ProviderID  string `json:"providerId"`
	SourceType  string `json:"sourceType"`
	Kind        string `json:"kind"`
	SubjectType string `json:"subjectType"`
	SubjectID   string `json:"subjectId"`
	Outcome     string `json:"outcome"`
	TargetType  string `json:"targetType"`
	TargetID    string `json:"targetId"`
}
type Edge struct {
	RuleTitle   string `json:"ruleTitle"`
	Explanation string `json:"explanation"`
	RuleID      string `json:"ruleId"`
	RuleVersion int64  `json:"ruleVersion"`
	Enabled     bool   `json:"enabled"`
	Outcome     string `json:"outcome"`
	TargetType  string `json:"targetType"`
	TargetID    string `json:"targetId"`
	ReasonCode  string `json:"reasonCode"`
	CreatedAt   int64  `json:"createdAt"`
}
type Item struct {
	Title     string `json:"title"`
	ID        string `json:"id"`
	EventID   string `json:"eventId"`
	CreatedAt int64  `json:"createdAt"`
	ReadAt    int64  `json:"readAt"`
	SummaryID string `json:"summaryId"`
	Count     int64  `json:"count"`
}
type Delivery struct {
	ID        string `json:"id"`
	EffectKey string `json:"effectKey"`
	Channel   string `json:"channel"`
	State     string `json:"state"`
	AttemptAt int64  `json:"attemptAt"`
	ErrorCode string `json:"errorCode"`
}
type Chain struct {
	Event      Event      `json:"event"`
	Edges      []Edge     `json:"edges"`
	Items      []Item     `json:"items"`
	Deliveries []Delivery `json:"deliveries"`
}
type Box struct {
	Items  []Item `json:"items"`
	Unread int64  `json:"unread"`
}
type Settings struct {
	QuietStart string `json:"quietStart"`
	QuietEnd   string `json:"quietEnd"`
	Resident   bool   `json:"resident"`
	Native     bool   `json:"native"`
	Due        bool   `json:"due"`
	Overdue    bool   `json:"overdue"`
	Daily      bool   `json:"daily"`
	Change     bool   `json:"change"`
}

func collect[T any](rows *sql.Rows, scan func(*sql.Rows, *T) error) (out []T, err error) {
	defer func() { err = errors.Join(err, rows.Close()) }()
	out = []T{}
	for rows.Next() {
		var v T
		if err := scan(rows, &v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

const workOrigin = "CASE WHEN e.subject_type='work_item' THEN e.subject_id ELSE coalesce((SELECT item FROM event_work WHERE source_key=e.source_key),'') END"
const eventCols = "SELECT " + workOrigin + ",e.id,e.provider_id,e.source_type,e.source_key,e.schema_version,e.kind,e.subject_type,e.subject_id,e.revision,CASE WHEN e.subject_type='external' AND NOT EXISTS(SELECT 1 FROM event_cursor c WHERE c.subject_id=e.subject_id AND c.authorized=1) THEN '' ELSE e.snapshot END,e.occurred_at,e.received_at,e.outcome FROM local_event e "

func readEvent(r interface{ Scan(...any) error }, v *Event) error {
	defer func() { v.Title = journal.Title(v.Kind) }()
	return r.Scan(&v.WorkItemID, &v.ID, &v.ProviderID, &v.SourceType, &v.SourceKey, &v.SchemaVersion, &v.Kind, &v.SubjectType, &v.SubjectID, &v.Revision, &v.Snapshot, &v.OccurredAt, &v.ReceivedAt, &v.Outcome)
}
func (e *Engine) Timeline(f Filter) ([]Event, error) {
	return e.timeline(f, "")
}
func (e *Engine) WorkItemEvents(id string) ([]Event, error) {
	if id == "" {
		return nil, invalid
	}
	return e.timeline(Filter{}, id)
}
func (e *Engine) timeline(f Filter, item string) ([]Event, error) {
	if e.db == nil {
		return nil, unavailable
	}
	if (f.TargetType == "") != (f.TargetID == "") {
		return nil, invalid
	}
	rows, err := e.db.Query(eventCols+`WHERE (?1='' OR e.provider_id=?1) AND (?8='' OR e.source_type=?8) AND (?2='' OR e.kind=?2)
 AND (?3='' OR e.subject_type=?3) AND (?4='' OR e.subject_id=?4)
 AND (?5='' OR e.outcome=?5)
 AND (?9='' OR (e.subject_type='work_item' AND e.subject_id=?9) OR e.source_key IN (SELECT source_key FROM event_work WHERE item=?9))
 AND (?6='' OR EXISTS(SELECT 1 FROM event_trace t WHERE t.event_id=e.id AND t.target_type=?6 AND t.target_id=?7))
 ORDER BY occurred_at DESC,e.rowid DESC`, f.ProviderID, f.Kind, f.SubjectType, f.SubjectID, f.Outcome, f.TargetType, f.TargetID, f.SourceType, item)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(r *sql.Rows, v *Event) error { return readEvent(r, v) })
}

const itemCols = "SELECT effect_key,coalesce(event_id,''),created_at,read_at,summary_id,count,coalesce((SELECT kind FROM local_event WHERE id=inbox.event_id),'daily') FROM inbox "

func readItem(r *sql.Rows, i *Item) error {
	var kind string
	defer func() {
		i.Title = journal.Title(kind)
		if i.Count > 1 {
			i.Title = fmt.Sprintf("你有 %d 条新提醒", i.Count)
		}
	}()
	return r.Scan(&i.ID, &i.EventID, &i.CreatedAt, &i.ReadAt, &i.SummaryID, &i.Count, &kind)
}
func (e *Engine) Trace(id string) (c Chain, err error) {
	err = e.write(func(tx *sql.Tx) error {
		err := readEvent(tx.QueryRow(eventCols+"WHERE e.id=?", id), &c.Event)
		if errors.Is(err, sql.ErrNoRows) {
			return missing
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query("SELECT rule_id,rule_version,enabled,outcome,target_type,target_id,reason_code,created_at FROM event_trace WHERE event_id=? ORDER BY id", id)
		if err != nil {
			return err
		}
		c.Edges, err = collect(rows, func(r *sql.Rows, v *Edge) error {
			defer func() { v.RuleTitle = rules[v.RuleID]; v.Explanation = explain(*v) }()
			return r.Scan(&v.RuleID, &v.RuleVersion, &v.Enabled, &v.Outcome, &v.TargetType, &v.TargetID, &v.ReasonCode, &v.CreatedAt)
		})
		if err != nil {
			return err
		}
		rows, err = tx.Query(itemCols+"WHERE effect_key IN (SELECT target_id FROM event_trace WHERE event_id=? AND target_type IN ('inbox','summary')) ORDER BY event_id IS NULL,rowid", id)
		if err != nil {
			return err
		}
		c.Items, err = collect(rows, readItem)
		if err != nil {
			return err
		}
		rows, err = tx.Query("SELECT id,coalesce(effect_key,''),channel,state,attempt_at,error_code FROM delivery WHERE id IN (SELECT target_id FROM event_trace WHERE event_id=? AND target_type='delivery')", id)
		if err != nil {
			return err
		}
		c.Deliveries, err = collect(rows, func(r *sql.Rows, v *Delivery) error {
			return r.Scan(&v.ID, &v.EffectKey, &v.Channel, &v.State, &v.AttemptAt, &v.ErrorCode)
		})
		return err
	})
	return
}
func (e *Engine) Inbox() (box Box, err error) {
	if e.db == nil {
		return box, unavailable
	}
	rows, err := e.db.Query(itemCols + "WHERE summary_id='' AND batch_id IN (SELECT id FROM event_batch WHERE closed=1) ORDER BY created_at DESC,rowid DESC")
	if err != nil {
		return box, err
	}
	box.Items, err = collect(rows, readItem)
	for _, i := range box.Items {
		if i.ReadAt == 0 {
			box.Unread++
		}
	}
	return
}
func (e *Engine) MarkRead(id string) error {
	if e.db == nil {
		return unavailable
	}
	if id == "" {
		return invalid
	}
	r, err := e.db.Exec("UPDATE inbox SET read_at=CASE WHEN read_at=0 THEN ? ELSE read_at END WHERE effect_key=? OR summary_id=?", e.now().Unix(), id, id)
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return missing
	}
	e.Signal()
	return nil
}
func (e *Engine) Settings() (s Settings, err error) {
	if e.db == nil {
		return s, unavailable
	}
	err = e.db.QueryRow(`SELECT quiet_start,quiet_end,resident,native,
 (SELECT enabled FROM trigger_rule WHERE id='due'),(SELECT enabled FROM trigger_rule WHERE id='overdue'),
 (SELECT enabled FROM trigger_rule WHERE id='daily'),(SELECT enabled FROM trigger_rule WHERE id='change') FROM event_settings`).Scan(&s.QuietStart, &s.QuietEnd, &s.Resident, &s.Native, &s.Due, &s.Overdue, &s.Daily, &s.Change)
	return
}
func Validate(s Settings) error {
	for _, v := range []string{s.QuietStart, s.QuietEnd} {
		if _, err := time.Parse("15:04", v); err != nil || len(v) != 5 {
			return invalid
		}
	}
	return nil
}
func (e *Engine) Save(s Settings) error {
	if err := Validate(s); err != nil {
		return err
	}
	err := e.write(func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE event_settings SET quiet_start=?,quiet_end=?,resident=?,native=?", s.QuietStart, s.QuietEnd, s.Resident, s.Native); err != nil {
			return err
		}
		for k, v := range map[string]bool{"due": s.Due, "overdue": s.Overdue, "daily": s.Daily, "change": s.Change} {
			if _, err := tx.Exec("UPDATE trigger_rule SET enabled=?,version=version+1 WHERE id=? AND enabled<>?", v, k, v); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil {
		e.Signal()
	}
	return err
}
