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

// Record jobs are independent of document coverage. No job authorizes a request.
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

// Only an authorized embedding response can select a target. Selecting the
// current space cancels an outstanding switch without changing active.
func updateEmbeddingSpace(ctx context.Context, tx *sql.Tx, space string) error {
	var selected bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM settings WHERE key='embedding.active' AND value=?)", space).Scan(&selected); err != nil {
		return err
	}
	if selected {
		if _, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE key='embedding.building'"); err != nil {
			return err
		}
	} else if err := store.SetSetting(ctx, tx, "embedding.building", space); err != nil {
		return err
	}
	return reconcileEmbeddingState(ctx, tx)
}

func clearEmbeddingSpaces(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE key IN ('embedding.active','embedding.building')"); err != nil {
		return err
	}
	return reconcileEmbeddingState(ctx, tx)
}

// Run once at the transaction boundary, after all changes to current_chunk.
// A revision is transiently empty between saveDocument and indexChunks.
func reconcileEmbeddingState(ctx context.Context, tx *sql.Tx) error {
	var active, building string
	if err := tx.QueryRowContext(ctx, `SELECT
 coalesce((SELECT value FROM settings WHERE key='embedding.active'),''),
 coalesce((SELECT value FROM settings WHERE key='embedding.building'),'')`).Scan(&active, &building); err != nil {
		return err
	}
	if building != "" {
		var covered bool
		if err := tx.QueryRowContext(ctx, `SELECT NOT EXISTS(
 SELECT 1 FROM current_chunk c WHERE NOT EXISTS(
 SELECT 1 FROM embedding e WHERE e.space_id=? AND e.input_hash=c.quote_hash))`, building).Scan(&covered); err != nil {
			return err
		}
		if covered {
			if active != building {
				if err := store.SetSetting(ctx, tx, "embedding.active", building); err != nil {
					return err
				}
			}
			if _, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE key='embedding.building'"); err != nil {
				return err
			}
		}
	}
	return reconcileDocumentJobs(tx)
}

// Document writes can span multiple statements, including file-state
// changes. Reconcile the final set before committing any of them.
func (s *Service) documentTransaction(ctx context.Context, run func(*sql.Tx) error) error {
	return s.transactionContext(ctx, func(tx *sql.Tx) error {
		if err := run(tx); err != nil {
			return err
		}
		return reconcileEmbeddingState(ctx, tx)
	})
}
