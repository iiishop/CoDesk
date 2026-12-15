package workspace

import "database/sql"

// Mirror the shared-preview guard on cold reads as well as dispatch. Older
// sessions can have a separate clarification task with no target reference.
// The outer query supplies t (task) and f (flow); private reads stay available.
const unresolvedAudience = `(t.audience='selected' AND (f.paused OR EXISTS(
 SELECT 1 FROM chat_task other LEFT JOIN chat_hold h ON h.goal=other.id AND h.revision=other.revision
 WHERE other.session=f.session AND (other.state='clarify' OR h.goal IS NOT NULL))))`

// An unaddressed clarification is not a new task. Keep the batch available
// for the next private decision, but don't release existing shared previews.
// The original task text stays intact for the planner.
func holdDecision(tx *sql.Tx, session string, first, last int64, changes []FlowTask) (bool, error) {
	if len(changes) != 1 || changes[0].ID != "" || changes[0].State != "clarify" {
		return false, nil
	}
	x := changes[0]
	if x.Revision != 0 || x.Audience != "private" || x.Note != "" || !required(x.Question, 4096) || !safeChatURLs(x.Question) {
		return false, ErrConflict
	}
	r, e := tx.Exec(`INSERT INTO chat_hold(goal,revision,first_seq,last_seq,question)
 SELECT id,revision,?,?,? FROM chat_task WHERE session=? AND state='ready' AND audience='selected'`, first, last, x.Question, session)
	if e != nil {
		return false, e
	}
	n, e := r.RowsAffected()
	return n > 0, e
}

func heldFirst(tx *sql.Tx, session string, first int64) (int64, error) {
	// Only replay contiguous undecided batches. Never include an intervening
	// private query or an unrelated work cancellation in the draft.
	var start int64
	e := tx.QueryRow(`SELECT coalesce(min(h.first_seq),?) FROM chat_hold h JOIN chat_task t
 ON t.id=h.goal AND t.revision=h.revision WHERE t.session=? AND h.last_seq=?
 AND NOT EXISTS(SELECT 1 FROM chat_work_stop WHERE session=t.session AND seq=?)`, first, session, first-1, first).Scan(&start)
	if e != nil || start < 1 || start > first {
		return 0, ErrConflict
	}
	return start, nil
}

// Match a work-only acknowledgement to the one live preview interrupted
// by this edit. It never changes a task, reissues a ticket or performs a write
// to the work item. The stored receipt remains authoritative.
func acknowledgeWorkStop(tx *sql.Tx, id string, seq int64) error {
	var ok bool
	e := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM chat_flow f JOIN chat_work_stop s ON s.session=f.session
 JOIN chat_work w ON w.session=f.session AND w.ticket=s.ticket
 WHERE f.session=? AND s.seq=? AND f.decided=s.seq-1 AND w.state='stopped'
 AND s.seq=(SELECT max(seq) FROM chat_input WHERE session=f.session))`, id, seq).Scan(&ok)
	if e != nil || !ok {
		return ErrConflict
	}
	return finishDecision(tx, id, seq)
}

func finishDecision(tx *sql.Tx, id string, seq int64) error {
	if _, e := tx.Exec("DELETE FROM chat_work_stop WHERE session=?", id); e != nil {
		return e
	}
	_, e := tx.Exec("UPDATE chat_flow SET paused=0,decided=? WHERE session=?", seq, id)
	return e
}
