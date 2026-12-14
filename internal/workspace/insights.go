package workspace

import (
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/store"
)

type InsightRule struct {
	Version   int64  `json:"version"`
	Enabled   bool   `json:"enabled"`
	Channel   string `json:"channel"`
	Frequency string `json:"frequency"`
}
type Insight struct {
	ID      string       `json:"id"`
	Kind    string       `json:"kind"`
	Reason  string       `json:"reason"`
	Next    string       `json:"next"`
	Sources []access.Ref `json:"sources"`
}

func (a *Agent) GetInsightRule() (r InsightRule, e error) {
	if a.s.db == nil {
		return r, access.ErrRestricted
	}
	e = a.s.db.QueryRow("SELECT version,enabled,channel,frequency FROM insight_rule").Scan(&r.Version, &r.Enabled, &r.Channel, &r.Frequency)
	return
}
func insightChannel(tx *sql.Tx, id string) bool {
	opts, ok, key, e := modelconfig.TargetTx(tx)
	return e == nil && ok && channelID(opts, key) == id
}

const withdrawInsight = "UPDATE insight_run SET state='withdrawn', suggestion='' WHERE state='visible'"

func (a *Agent) SaveInsightRule(r InsightRule) (InsightRule, error) {
	if r.Frequency != "daily" && r.Frequency != "hourly" {
		return InsightRule{}, ErrConflict
	}
	if !r.Enabled {
		r.Channel = ""
	}
	err := a.s.transaction(func(tx *sql.Tx) error {
		if r.Enabled && !insightChannel(tx, r.Channel) {
			return access.ErrRestricted
		}
		var old string
		if e := tx.QueryRow("SELECT channel FROM insight_rule WHERE version=?", r.Version).Scan(&old); e != nil {
			if errors.Is(e, sql.ErrNoRows) {
				return ErrConflict
			}
			return e
		}
		if old != r.Channel {
			if _, e := tx.Exec("UPDATE insight_event SET pending=0"); e != nil {
				return e
			}
			if _, e := tx.Exec(withdrawInsight); e != nil {
				return e
			}
		}
		_, e := tx.Exec("UPDATE insight_rule SET version=version+1,enabled=?,channel=?,frequency=? WHERE version=?", r.Enabled, r.Channel, r.Frequency, r.Version)
		return e
	})
	if err != nil {
		return InsightRule{}, err
	}
	a.s.signalReminder()
	r.Version++
	return r, nil
}

type insightRun struct {
	remaining         int
	id, policy, stamp string
	rule              InsightRule
	refs              []access.Ref
	owner             *access.Owner
}

func (r *insightRun) verify(a *Agent, tx *sql.Tx, now time.Time) error {
	var version int64
	var start, end string
	e := tx.QueryRow("SELECT version,quiet_start,quiet_end FROM insight_rule CROSS JOIN event_settings WHERE enabled AND channel=?", r.rule.Channel).Scan(&version, &start, &end)
	if e != nil || !insightChannel(tx, r.rule.Channel) {
		return access.ErrRestricted
	}
	if !now.IsZero() && (version != r.rule.Version || store.Quiet(now, start, end)) {
		return access.ErrRestricted
	}
	stamp, e := r.owner.PrivateStampTx(a.s.ctx, tx, r.policy, r.rule.Channel, r.refs)
	if e != nil || r.stamp != "" && stamp != r.stamp {
		return access.ErrRestricted
	}
	if r.stamp == "" {
		r.stamp = stamp
	}
	return nil
}

// Only the current private highlight is projected. Verify every input,
// including retrieved fragments omitted from the shorter citation list.
func (a *Agent) InsightBoard() ([]Insight, error) {
	o, ch, _, e := a.disclosureOwner()
	if e != nil {
		return nil, access.ErrRestricted
	}
	r := insightRun{owner: o, rule: InsightRule{Channel: ch.ID}}
	var out []Insight
	e = a.s.readRecall(func(read *recallRead) error {
		var raw, refs string
		e := read.tx.QueryRow("SELECT id,policy,stamp,refs,suggestion FROM insight_run WHERE state='visible' AND channel=?", ch.ID).Scan(&r.id, &r.policy, &r.stamp, &refs, &raw)
		if errors.Is(e, sql.ErrNoRows) {
			return nil
		}
		if e != nil {
			return e
		}
		var v Insight
		if json.Unmarshal([]byte(refs), &r.refs) != nil || json.Unmarshal([]byte(raw), &v) != nil || v.ID != r.id || r.stamp == "" {
			return access.ErrRestricted
		}
		if r.verify(a, read.tx, time.Time{}) == nil {
			out = []Insight{v}
		}
		return nil
	})
	if e != nil {
		return nil, access.ErrRestricted
	}
	return out, nil
}

func (a *Agent) OpenInsightSource(id string, index int) (string, error) {
	board, e := a.InsightBoard()
	if e != nil || len(board) != 1 || board[0].ID != id || index < 0 || index >= len(board[0].Sources) {
		return "", access.ErrRestricted
	}
	ref := board[0].Sources[index]
	o, _, _, e := a.disclosureOwner()
	if e != nil {
		return "", access.ErrRestricted
	}
	parts, e := o.Read(a.s.ctx, []access.Ref{ref})
	if e != nil {
		return "", access.ErrRestricted
	}
	board, e = a.InsightBoard()
	if e != nil || len(board) != 1 || board[0].ID != id {
		return "", access.ErrRestricted
	}
	return parts[0], nil
}
