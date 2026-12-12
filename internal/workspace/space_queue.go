package workspace

import (
	"context"
	"database/sql"

	"github.com/iiishop/CoDesk/internal/store"
)

// Document jobs use model_version for the complete space identity, not just
// the model name. An empty target means no space is configured. Record jobs
// have a separate lifecycle and must survive document reconciliation.
const documentSpaces = `WITH spaces(id) AS (
 SELECT value FROM settings WHERE key IN ('embedding.active','embedding.building')
 UNION ALL SELECT '' WHERE NOT EXISTS (
   SELECT 1 FROM settings WHERE key IN ('embedding.active','embedding.building'))
)`

const enqueueMissing = documentSpaces + `
INSERT OR IGNORE INTO index_job(object,rev,chunk_hash,model_version,action)
SELECT c.doc,c.rev,c.quote_hash,s.id,'embed' FROM current_chunk c CROSS JOIN spaces s
WHERE NOT EXISTS (SELECT 1 FROM embedding e WHERE e.space_id=s.id AND e.input_hash=c.quote_hash)`

// Reconcile when the target set changes or at startup. Both jobs and
// pointers commit together. No queued work authorizes a provider request.
func reconcileDocumentJobs(tx *sql.Tx) error {
	if _, err := tx.Exec(documentSpaces + `
 DELETE FROM index_job AS j WHERE j.action='embed'
 AND j.object IN (SELECT id FROM document)
 AND (j.model_version NOT IN (SELECT id FROM spaces)
   OR EXISTS (SELECT 1 FROM embedding e WHERE e.space_id=j.model_version AND e.input_hash=j.chunk_hash)
   OR NOT EXISTS (SELECT 1 FROM current_chunk c WHERE c.doc=j.object AND c.rev=j.rev AND c.quote_hash=j.chunk_hash))`); err != nil {
		return err
	}
	_, err := tx.Exec(enqueueMissing)
	return err
}

func clearEmbeddingSpaces(tx *sql.Tx) error {
	if _, err := tx.Exec("DELETE FROM settings WHERE key IN ('embedding.active','embedding.building')"); err != nil {
		return err
	}
	return reconcileDocumentJobs(tx)
}

// Keep the previous space readable until the explicitly requested target
// covers all current inputs. Re-selecting an old space reuses its vectors.
func updateEmbeddingSpace(ctx context.Context, tx *sql.Tx, space string, chunks []Citation) error {
	var active, building string
	if err := tx.QueryRow(`SELECT
 coalesce((SELECT value FROM settings WHERE key='embedding.active'),''),
 coalesce((SELECT value FROM settings WHERE key='embedding.building'),'')`).Scan(&active, &building); err != nil {
		return err
	}
	if (space == active && building == "") || space == building {
		// One vector covers every current occurrence of the same input.
		for _, c := range chunks {
			if _, err := tx.Exec(`DELETE FROM index_job WHERE action='embed' AND model_version=? AND chunk_hash=?`, space, c.QuoteHash); err != nil {
				return err
			}
		}
		if space == active {
			return nil
		}
	}
	var missing bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM current_chunk c WHERE NOT EXISTS
 (SELECT 1 FROM embedding e WHERE e.space_id=? AND e.input_hash=c.quote_hash))`, space).Scan(&missing); err != nil {
		return err
	}
	if space != active && missing {
		if building == space {
			return nil
		}
		if err := store.SetSetting(ctx, tx, "embedding.building", space); err != nil {
			return err
		}
	} else {
		if _, err := tx.Exec("DELETE FROM settings WHERE key='embedding.building'"); err != nil {
			return err
		}
		if err := store.SetSetting(ctx, tx, "embedding.active", space); err != nil {
			return err
		}
	}
	return reconcileDocumentJobs(tx)
}
