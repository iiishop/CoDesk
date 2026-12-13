package events

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

type ReminderRules struct {
	Version    int64    `json:"version"`
	Enabled    bool     `json:"enabled"`
	Brief      bool     `json:"brief"`
	BriefTime  string   `json:"briefTime"`
	Time       string   `json:"time"`
	LeadDays   int      `json:"leadDays"`
	Repeat     string   `json:"repeat"`
	Scope      string   `json:"scope"`
	Conditions []string `json:"conditions"`
}
type Reminder struct {
	WorkID    string `json:"workId"`
	Revision  int64  `json:"revision"`
	Title     string `json:"title"`
	Condition string `json:"condition"`
	Reason    string `json:"reason"`
	Next      string `json:"next"`
	Date      string `json:"date"`
	WaitIndex int    `json:"waitIndex"`
	EventID   string `json:"eventId"`
	Evidence  string `json:"evidence"`
}
type Board struct {
	Day      string     `json:"day"`
	BriefDay string     `json:"briefDay"`
	Items    []Reminder `json:"items"`
	Brief    []Reminder `json:"brief"`
}

var messages = map[string]struct{ kind, reason, next string }{
	"near":     {"work_due", "事项临近截止", "核对交付进度"},
	"waiting":  {"work_wait", "预计回复日已过", "查看等待记录，确认是否需要跟进"},
	"blocked":  {"work_dependency", "前置事项尚未完成", "查看前置事项"},
	"report":   {"work_role", "尚未汇报", "核对汇报内容和接收人"},
	"decision": {"work_evidence", "有待决策的进展", "查看依据并确认下一步"},
}

func readRules(tx *sql.Tx) (ReminderRules, error) {
	var r ReminderRules
	var raw string
	if err := tx.QueryRow("SELECT config FROM reminder_rules ORDER BY version DESC LIMIT 1").Scan(&raw); err != nil {
		return r, err
	}
	err := json.Unmarshal([]byte(raw), &r)
	return r, err
}

func (e *Engine) ReminderRules() (r ReminderRules, err error) {
	err = e.write(func(tx *sql.Tx) error {
		var err error
		r, err = readRules(tx)
		return err
	})
	return
}

func (e *Engine) SaveReminderRules(r ReminderRules) (ReminderRules, error) {
	if Validate(Settings{QuietStart: r.Time, QuietEnd: r.BriefTime}) != nil || r.LeadDays < 0 || r.LeadDays > 30 || !slices.Contains([]string{"once", "daily", "weekly"}, r.Repeat) {
		return ReminderRules{}, invalid
	}
	for i, c := range r.Conditions {
		if messages[c].kind == "" || slices.Contains(r.Conditions[:i], c) {
			return ReminderRules{}, invalid
		}
	}
	err := e.write(func(tx *sql.Tx) error {
		prev, err := readRules(tx)
		if err != nil {
			return err
		}
		if r.Version != prev.Version {
			return conflict
		}
		if r.Scope != prev.Scope && !slices.Contains([]string{"all", "assigned", "mine"}, r.Scope) {
			id, ok := strings.CutPrefix(r.Scope, "work:")
			if !ok || id == "" {
				return invalid
			}
			var exists bool
			if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM assignment_live WHERE work=?)", id).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				return invalid
			}
		}
		if r.Enabled == prev.Enabled && r.Brief == prev.Brief && r.BriefTime == prev.BriefTime &&
			r.Time == prev.Time && r.LeadDays == prev.LeadDays && r.Scope == prev.Scope &&
			r.Repeat == prev.Repeat && slices.Equal(r.Conditions, prev.Conditions) {
			return nil
		}
		r.Version++
		raw, err := json.Marshal(r)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT INTO reminder_rules VALUES(?,?)", r.Version, string(raw)); err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE trigger_rule SET version=?,enabled=? AND (id='reminder' OR ?),lead=? WHERE id IN ('brief','reminder')", r.Version, r.Enabled, r.Brief, r.LeadDays*86400)
		return err
	})
	if err != nil {
		return ReminderRules{}, err
	}
	e.Signal()
	return r, nil
}

type fact struct {
	Reminder
	part, identity, proof, token string
}

func (e *Engine) facts(tx *sql.Tx, r ReminderRules, now time.Time) ([]fact, error) {
	if e.AuthorizeReminder == nil {
		return nil, unavailable
	}
	day := now.Format(time.DateOnly)
	rows, err := tx.Query(`SELECT work,revision,condition,part,deadline,identity,evidence FROM reminder_facts
 WHERE (?1='all' OR (?1='mine' AND mine) OR (?1='assigned' AND assigned) OR ?1='work:'||work)
 AND (condition<>'near' OR deadline BETWEEN ?2 AND ?3)
 AND (condition<>'waiting' OR deadline<?2)
 ORDER BY work,condition,part`, r.Scope, day, now.AddDate(0, 0, r.LeadDays).Format(time.DateOnly))
	if err != nil {
		return nil, err
	}
	list, err := collect(rows, func(row *sql.Rows, f *fact) error {
		return row.Scan(&f.WorkID, &f.Revision, &f.Condition, &f.part, &f.Date, &f.identity, &f.Evidence)
	})
	if err != nil {
		return nil, err
	}
	var out []fact
	for _, f := range list {
		msg := messages[f.Condition]
		if msg.kind == "" || !slices.Contains(r.Conditions, f.Condition) {
			continue
		}
		if f.Date != "" {
			if _, err = time.Parse(time.DateOnly, f.Date); err != nil {
				continue
			}
		}
		f.proof, err = e.AuthorizeReminder(tx, f.WorkID, f.Revision, msg.kind, f.part)
		if err != nil || f.proof == "" {
			continue
		}
		f.WaitIndex = -1
		if f.Condition == "waiting" {
			f.WaitIndex, err = strconv.Atoi(f.part)
			if err != nil {
				return nil, err
			}
		}
		f.Reason, f.Next = msg.reason, msg.next
		// Work revision fences the read, but isn't the identity of either clock.
		// Updating one date must not consume or replace its sibling.
		// The board and dispatch both identify a condition by work and kind.
		// Only individual waits have separate clocks. Each blocker/recipient
		// must qualify before it can witness the same ongoing condition.
		if f.Condition == "blocked" || f.Condition == "report" {
			if n := len(out); n > 0 && out[n-1].WorkID == f.WorkID && out[n-1].Condition == f.Condition {
				continue
			}
			f.token = key(f.WorkID, f.Condition, f.identity)
		} else {
			f.token = key(f.WorkID, f.Condition, f.part, f.identity)
		}
		out = append(out, f)
	}
	return out, nil
}

func reminderKey(r ReminderRules, f fact, now time.Time) string {
	// Before today’s trigger, yesterday’s quiet digest is still eligible.
	// enqueue never backfills a missed day.
	if now.Format("15:04") < r.Time {
		now = now.AddDate(0, 0, -1)
	}
	window := "once"
	switch r.Repeat {
	case "daily":
		window = now.Format(time.DateOnly)
	case "weekly":
		window = now.AddDate(0, 0, -(int(now.Weekday())+6)%7).Format(time.DateOnly)
	}
	return key("reminder", fmt.Sprint(r.Version), f.token, window)
}

type briefReference struct {
	WorkID    string `json:"workId"`
	Revision  int64  `json:"revision"`
	Evidence  string `json:"evidence"`
	Condition string `json:"condition"`
	Part      string `json:"part"`
	Proof     string `json:"proof"`
}

func (f fact) reference() briefReference {
	return briefReference{f.WorkID, f.Revision, f.Evidence, f.Condition, f.part, key(f.token, f.proof)}
}

type plan struct {
	slot
	refs []briefReference
}

func (e *Engine) plans(tx *sql.Tx, now time.Time) (map[string]plan, error) {
	r, err := readRules(tx)
	if err != nil || !r.Enabled {
		return nil, err
	}
	facts, err := e.facts(tx, r, now)
	if err != nil {
		return nil, err
	}
	day := now.Format(time.DateOnly)
	out := map[string]plan{}
	var refs []briefReference
	for _, f := range facts {
		refs = append(refs, f.reference())

		k := reminderKey(r, f, now)
		out[k] = plan{slot: slot{Key: k, Subject: f.WorkID, Revision: f.Revision, Rule: "reminder", Point: f.Condition, Snapshot: f.proof, Fire: now.Unix()}}
	}
	if r.Brief && len(refs) > 0 {
		raw, err := json.Marshal(refs)
		if err != nil {
			return nil, err
		}
		// Keep the day-level inbox effect stable. A skipped attempt has no
		// effect, but its immutable source key belongs to the audit trail.
		// Advance only after the skip commits, never while a lease is live.
		var skipped int64
		if err := tx.QueryRow(`SELECT coalesce(max(s.id),0)
 FROM schedule s JOIN local_event v ON v.workspace='local' AND v.provider_id=s.provider_id AND v.source_key=s.source_key
 WHERE s.subject_type='assignment' AND s.subject_id=? AND s.rule_id='brief'
 AND s.revision=? AND v.outcome='skipped'`, day, r.Version).Scan(&skipped); err != nil {
			return nil, err
		}
		k := key("brief", fmt.Sprint(r.Version), day)
		if skipped != 0 {
			k = key(k, fmt.Sprint(skipped))
		}
		out[k] = plan{slot: slot{Key: k, Subject: day, Revision: r.Version, Rule: "brief", Point: day, Snapshot: key(string(raw)), Fire: now.Unix()}, refs: refs}
	}
	return out, nil
}

func (e *Engine) enqueue(tx *sql.Tx, now time.Time) error {
	r, err := readRules(tx)
	if err != nil || !r.Enabled {
		return err
	}
	clock := now.Format("15:04")
	if clock < r.Time && (!r.Brief || clock < r.BriefTime) {
		return nil
	}
	plans, err := e.plans(tx, now)
	if err != nil {
		return err
	}
	for _, p := range plans {
		if p.Rule == "brief" && clock < r.BriefTime || p.Rule == "reminder" && clock < r.Time {
			continue
		}
		_, err = tx.Exec(`INSERT INTO schedule(source_type,source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at)
 SELECT 'assignment',?,?,'assignment',?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM schedule WHERE source_key=?)
 AND (?<>'brief' OR NOT EXISTS(SELECT 1 FROM personal_brief WHERE day=?))`, p.Key, p.Rule, p.Subject, p.Revision, p.Snapshot, p.Point, p.Fire, p.Key, p.Rule, p.Point)
		if err != nil {
			return err
		}
		if p.Rule == "reminder" {
			if _, err = tx.Exec("INSERT INTO event_work VALUES(?,?) ON CONFLICT(source_key) DO NOTHING", p.Key, p.Subject); err != nil {
				return err
			}
		}
	}
	return nil
}

func (e *Engine) ReminderBoard() (Board, error) {
	var b Board
	now := e.now()
	b.Day = now.Format(time.DateOnly)
	err := e.write(func(tx *sql.Tx) error {
		r, err := readRules(tx)
		if err != nil {
			return err
		}
		list, err := e.facts(tx, r, now)
		if err != nil {
			return err
		}
		var raw, briefID string
		var refs []briefReference
		err = tx.QueryRow("SELECT event_id,refs FROM personal_brief WHERE day=?", b.Day).Scan(&briefID, &raw)
		if err == nil {
			if err = json.Unmarshal([]byte(raw), &refs); err != nil {
				return err
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		for _, f := range list {
			err = tx.QueryRow(`SELECT title,coalesce((SELECT e.id FROM local_event e JOIN inbox i ON i.event_id=e.id JOIN schedule s ON s.source_key=e.source_key WHERE e.source_key=? AND s.snapshot=?),'') FROM work_item WHERE id=? AND revision=? AND deleted=0`, reminderKey(r, f, now), f.proof, f.WorkID, f.Revision).Scan(&f.Title, &f.EventID)
			if err != nil {
				return err
			}
			b.Items = append(b.Items, f.Reminder)
			if slices.Contains(refs, f.reference()) {
				b.BriefDay = b.Day
				f.EventID = briefID
				b.Brief = append(b.Brief, f.Reminder)
			}
		}
		return nil
	})
	if err != nil {
		return Board{}, err
	}
	return b, nil
}
