package store

import (
	"context"
	"database/sql"
	_ "embed"
	"fmt"
)

//go:embed migrations/008-batch.sql
var batchSchema string

func migrateBatch(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, batchSchema); err != nil {
		return err
	}
	for _, table := range []string{"entity", "exchange", "document", "claim", "commitment", "work_item", "local_event", "knowledge_type", "knowledge_record", "entry", "folder"} {
		rev, deleted := "revision", "deleted"
		switch table {
		case "local_event":
			deleted = "0"
		case "knowledge_type", "knowledge_record":
			rev = "rev"
			deleted = "state='deleted'"
		case "folder", "entry":
			rev = "rev"
			deleted = "0"
		}
		if _, err := tx.ExecContext(ctx, fmt.Sprintf("INSERT INTO object_ref SELECT '%s',id,%s,%s FROM %s", table, rev, deleted, table)); err != nil {
			return err
		}
		if deleted != "0" {
			deleted = "NEW." + deleted
		}
		for _, op := range []string{"INSERT", "UPDATE"} {
			if _, err := tx.ExecContext(ctx, fmt.Sprintf(`CREATE TRIGGER ref_%s_%s AFTER %s ON %s BEGIN
 INSERT INTO object_ref VALUES('%s',NEW.id,NEW.%s,%s)
 ON CONFLICT(kind,id) DO UPDATE SET head_rev=excluded.head_rev,deleted=excluded.deleted; END`, table, op, op, table, table, rev, deleted)); err != nil {
				return err
			}
		}
	}
	return nil
}
