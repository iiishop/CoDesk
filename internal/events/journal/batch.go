package journal

import (
	"crypto/rand"
	"database/sql"
	"strconv"
	"time"
)

func BatchEvent(tx *sql.Tx, batch string, rev int64, state, digest string) (string, error) {
	id := rand.Text()
	now := time.Now().Unix()
	_, e := tx.Exec(`INSERT INTO local_event(id,provider_id,source_type,source_key,kind,subject_type,subject_id,revision,snapshot,occurred_at,received_at,outcome)
 VALUES(?,'local','proposal_batch',?,?,'proposal_batch',?,?,?,?,?,?)`, id, "batch:"+batch+":"+state+":"+strconv.FormatInt(rev, 10), "batch."+state, batch, rev, digest, now, now, state)
	return id, e
}
func BatchTrace(tx *sql.Tx, event, kind, target, outcome string) error {
	_, e := tx.Exec(`INSERT INTO event_trace(event_id,rule_id,rule_version,enabled,outcome,target_type,target_id,reason_code,created_at) VALUES(?,'manual_review',1,1,?,?,?, ?,unixepoch())`, event, outcome, kind, target, "batch."+outcome)
	return e
}
