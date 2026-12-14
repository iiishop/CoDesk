package workspace

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/store"
)

// RunInsights is host-only. A slow provider never blocks local reminders.
func RunInsights(ctx context.Context, a *Agent, wake <-chan struct{}) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-wake:
			if e := scanInsights(a, time.Now()); e != nil && ctx.Err() == nil {
				log.Print("private insight scan failed")
			}
		}
	}
}

func insightRoot(r access.Ref) Ref {
	k := r.Kind
	switch k {
	case "paragraph":
		k = "document"
	case "field":
		k = "entity"
	case "work_wait", "work_field", "work_due", "work_evidence", "work_check", "work_deliverable":
		k = "work_item"
	case "exchange", "commitment":
	default:
		return Ref{}
	}
	return Ref{k, r.ID, r.Revision}
}

func (a *Agent) insightPending(now time.Time) (map[Ref]bool, error) {
	rows, e := a.s.db.QueryContext(a.s.ctx, `SELECT kind,object,revision FROM insight_event
 WHERE pending AND EXISTS(SELECT 1 FROM insight_rule WHERE enabled AND last_attempt +
 CASE frequency WHEN 'hourly' THEN 3600 ELSE 86400 END<=?)
`, now.Unix())
	if e != nil {
		return nil, e
	}
	refs, e := collect(rows, func(row *sql.Rows) (r Ref, e error) { e = row.Scan(&r.Kind, &r.ID, &r.Revision); return })
	if e != nil || len(refs) == 0 {
		return nil, e
	}
	var start, end string
	if e = a.s.db.QueryRow("SELECT quiet_start,quiet_end FROM event_settings").Scan(&start, &end); e != nil || store.Quiet(now, start, end) {
		return nil, e
	}
	pending := map[Ref]bool{}
	for _, r := range refs {
		pending[r] = true
	}
	return pending, nil
}

// Exclude closed work and settled promises both as triggers and as lookup hits.
func insightCandidates(tx *sql.Tx, items []AccessItem) ([]access.Ref, error) {
	var refs []access.Ref
	for _, item := range items {
		if !item.Selectable {
			continue
		}
		r := item.Ref
		root := insightRoot(r)
		var query string
		switch root.Kind {
		case "":
			continue
		case "work_item":
			query = "SELECT EXISTS(SELECT 1 FROM work_item WHERE id=? AND status NOT IN ('done','cancelled'))"
		case "commitment":
			query = "SELECT EXISTS(SELECT 1 FROM commitment WHERE id=? AND status IN ('tentative','agreed'))"
		case "entity":
			if r.Part != "bio" {
				continue
			}
			query = "SELECT EXISTS(SELECT 1 FROM entity WHERE id=? AND kind='project')"
		}
		if query != "" {
			var active bool
			if e := tx.QueryRow(query, r.ID).Scan(&active); e != nil {
				return nil, e
			}
			if !active {
				continue
			}
		}
		refs = append(refs, r)
	}
	return refs, nil
}

func scanInsights(a *Agent, now time.Time) error {
	rule, e := a.GetInsightRule()
	if e != nil || !rule.Enabled || a.bridge == nil {
		return e
	}
	pending, e := a.insightPending(now)
	if e != nil || len(pending) == 0 {
		return e
	}
	bridge := a.bridge()
	if bridge == nil || !bridge.Alive() {
		return nil
	}
	o, ch, _, e := a.disclosureOwner()
	if e != nil || ch.ID != rule.Channel {
		return access.ErrRestricted
	}
	r := insightRun{id: rand.Text(), owner: o, rule: rule}
	var pool, seeds []access.Ref
	e = o.Inspect(a.s.ctx, func(tx *sql.Tx, policy access.Policy, version string, _ map[access.Selector][]string) error {
		// A root with no channel grant can never pass the gate. Avoid a
		// catalog walk on every tick while waiting for the first grant.
		if !slices.ContainsFunc(policy.Bindings, func(b access.Binding) bool {
			return pending[Ref{b.Ref.Kind, b.Ref.ID, b.Ref.Revision}] && b.AI == "models" && slices.Contains(b.Models, ch.ID)
		}) {
			return nil
		}
		r.policy = version
		var c DisclosureCatalog
		if err := catalogItems(a.s.ctx, tx, &c); err != nil {
			return err
		}
		var err error
		pool, err = insightCandidates(tx, c.Items)
		return err
	})
	if e != nil {
		return e
	}
	if len(pool) == 0 {
		return nil
	}
	for _, ref := range pool {
		if pending[insightRoot(ref)] {
			seeds = append(seeds, ref)
		}
	}
	r.remaining = 12000
	r.refs, e = r.match(a, seeds, "")
	if e != nil || len(r.refs) == 0 {
		return e
	}
	// Coalesce a burst into one bounded review rather than draining a backlog.
	events := map[Ref]bool{}
	for _, ref := range r.refs {
		events[insightRoot(ref)] = true
	}

	a.mu.Lock()
	model, e := a.config.Resolve(a.s.ctx, modelconfig.Options{}, "")
	if e == nil {
		e = a.s.transaction(func(tx *sql.Tx) error {
			if err := r.verify(a, tx, now); err != nil {
				return err
			}
			var id int
			if err := tx.QueryRow(`UPDATE insight_rule SET last_attempt=? WHERE last_attempt+
 CASE frequency WHEN 'hourly' THEN 3600 ELSE 86400 END<=? RETURNING id`, now.Unix(), now.Unix()).Scan(&id); err != nil {
				return err
			}
			for root := range events {
				if err := tx.QueryRow("UPDATE insight_event SET pending=0 WHERE kind=? AND object=? AND revision=? AND pending RETURNING pending", root.Kind, root.ID, root.Revision).Scan(&id); err != nil {
					return err
				}
			}
			raw, err := json.Marshal(r.refs)
			if err != nil {
				return err
			}
			_, err = tx.Exec("INSERT INTO insight_run(id,attempted,rule_version,channel,policy,state,refs,stamp) VALUES(?,?,?,?,?,'attempted',?,?)", r.id, now.Unix(), rule.Version, rule.Channel, r.policy, string(raw), r.stamp)
			return err
		})
	}
	a.mu.Unlock()
	if e != nil {
		return e
	}
	ctx, cancel := context.WithTimeout(a.s.ctx, 30*time.Second)
	defer cancel()
	result, runErr := r.review(ctx, a, bridge, model, pool)
	e = a.s.transaction(func(tx *sql.Tx) error {
		state, body := "failed", ""
		if runErr == nil {
			if r.verify(a, tx, a.chatClock()) != nil {
				state = "withdrawn"
			} else {
				var err error
				state, body, err = publishInsight(tx, result)
				if err != nil {
					return err
				}
			}
		}
		_, err := tx.Exec("UPDATE insight_run SET state=?,suggestion=? WHERE id=?", state, body, r.id)
		return err
	})
	a.s.signalReminder()
	return errors.Join(e, runErr)
}

// Publication identity excludes run IDs, uncited inputs and citation order.
// Preserve the original order on the board because source indexes are public.
func insightKey(v Insight) string {
	sources := make([]string, len(v.Sources))
	for i, ref := range v.Sources {
		sources[i] = store.EventKey(ref.Kind, ref.ID, strconv.FormatInt(ref.Revision, 10), ref.Part)
	}
	slices.Sort(sources)
	return store.EventKey(append([]string{v.Kind, v.Reason, v.Next}, sources...)...)
}

// Claim only a verified recommendation, in the same transaction as replacing
// the board. A lookup is not a review of the retrieved event as a trigger.
func publishInsight(tx *sql.Tx, v *Insight) (string, string, error) {
	const claim = `INSERT INTO event_seen(subject_id,upstream) VALUES('insight:v1',?)
 ON CONFLICT(subject_id,upstream) DO NOTHING`
	// A board saved before publication receipts were introduced is already seen.
	var prior string
	err := tx.QueryRow("SELECT suggestion FROM insight_run WHERE state='visible'").Scan(&prior)
	if err == nil {
		var prev Insight
		if err = json.Unmarshal([]byte(prior), &prev); err != nil {
			return "", "", err
		}
		if _, err = tx.Exec(claim, insightKey(prev)); err != nil {
			return "", "", err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return "", "", err
	}
	if v == nil {
		_, err = tx.Exec(withdrawInsight)
		return "none", "", err
	}
	res, err := tx.Exec(claim, insightKey(*v))
	if err != nil {
		return "", "", err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return "", "", err
	}
	if n == 0 {
		return "duplicate", "", nil
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return "", "", err
	}
	_, err = tx.Exec(withdrawInsight)
	return "visible", string(raw), err
}

// Reserve space for the serialized part header, index and separators.
func (r *insightRun) match(a *Agent, refs []access.Ref, query string) ([]access.Ref, error) {
	count := 0
	return r.owner.MatchPrivate(a.s.ctx, r.policy, r.rule.Channel, refs, func(access.Ref) bool { return false }, func(text string) int {
		if count == 8 || !required(text, 8000) || !strings.Contains(strings.ToLower(text), strings.ToLower(query)) {
			return 0
		}
		encoded, err := json.Marshal(text)
		if err != nil || len(encoded)+128 > r.remaining {
			return 0
		}
		r.remaining -= len(encoded) + 128
		count++
		return 1
	})
}

func (r *insightRun) lookup(a *Agent, pool []access.Ref, q insightLookup) error {
	if !required(q.Kind, 32) || len(q.Query) > 256 {
		return access.ErrRestricted
	}
	var candidates []access.Ref
	for _, ref := range pool {
		if ref.Kind == q.Kind && !slices.Contains(r.refs, ref) {
			candidates = append(candidates, ref)
		}
	}
	hits, e := r.match(a, candidates, q.Query)
	if e != nil {
		return e
	}
	if len(hits) == 0 {
		return sql.ErrNoRows
	}
	return a.s.transaction(func(tx *sql.Tx) error {
		if err := r.verify(a, tx, a.chatClock()); err != nil {
			return err
		}
		r.refs = append(r.refs, hits...)
		r.stamp = ""
		if err := r.verify(a, tx, a.chatClock()); err != nil {
			return err
		}
		raw, err := json.Marshal(r.refs)
		if err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE insight_run SET refs=?,stamp=? WHERE id=?", string(raw), r.stamp, r.id)
		return err
	})
}
