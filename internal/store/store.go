package store

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

//go:embed migrations/001-initial.sql
var initial string

//go:embed migrations/002-workspace.sql
var workspace string

//go:embed migrations/003-work.sql
var work string

//go:embed migrations/canvas.sql
var canvasSchema string

// Independent additive schema so parallel migrations can be applied in either order.
func migrateCanvas(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, canvasSchema)
	return err
}

//go:embed migrations/004-events.sql
var eventSchema string

type migration func(context.Context, *sql.Tx) error

func script(body string) migration {
	return func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, body)
		return err
	}
}

func migrateEvents(ctx context.Context, tx *sql.Tx) error {
	for _, name := range []string{"pending_revision", "organized_revision"} {
		var exists bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pragma_table_info('exchange') WHERE name=?)", name).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			if _, err := tx.ExecContext(ctx, "ALTER TABLE exchange ADD COLUMN "+name+" INTEGER NOT NULL DEFAULT 0"); err != nil {
				return err
			}
		}
	}
	return script(eventSchema)(ctx, tx)
}

//go:embed migrations/005-connectors.sql
var connectors string

func migrateConnectors(ctx context.Context, tx *sql.Tx) error {
	var upgraded bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pragma_table_info('external_execution') WHERE name='cursor_id')").Scan(&upgraded); err != nil || upgraded {
		return err
	}
	return script(connectors)(ctx, tx)
}

//go:embed migrations/007-archive.sql
var archive string

//go:embed migrations/009-fields.sql
var fields string

//go:embed migrations/010-profiles.sql
var profiles string

//go:embed migrations/011-organization-relations.sql
var organizationRelations string

//go:embed migrations/012-access.sql
var accessSchema string

//go:embed migrations/013-assignment.sql
var assignmentSchema string

//go:embed migrations/014-followup.sql
var followupSchema string

//go:embed migrations/015-reminders.sql
var reminderSchema string

//go:embed migrations/016-chat.sql
var chatSchema string

//go:embed migrations/017-insights.sql
var insightSchema string

func migrateInsights(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, insightSchema); err != nil {
		return err
	}
	for _, table := range []string{"exchange", "commitment", "work_item", "document", "entity"} {
		if _, err := tx.ExecContext(ctx, fmt.Sprintf(`CREATE TRIGGER insight_retire_%[1]s AFTER UPDATE ON %[1]s
 WHEN new.revision<>old.revision OR new.deleted<>old.deleted
 BEGIN
 UPDATE insight_event SET pending=0 WHERE kind='%[1]s' AND object=old.id AND revision=old.revision;
 UPDATE insight_run SET state='withdrawn',suggestion='' WHERE state='visible'
 AND EXISTS(SELECT 1 FROM json_each(refs) WHERE value->>'$.id'=old.id);
 END`, table)); err != nil {
			return err
		}
		for _, action := range []string{"INSERT", "UPDATE"} {
			condition := "new.deleted=0"
			if action == "UPDATE" {
				condition += " AND new.revision>old.revision"
			}
			switch table {
			case "entity":
				condition += " AND new.kind='project'"
			case "work_item":
				condition += " AND new.status NOT IN ('done','cancelled')"
			case "commitment":
				condition += " AND new.status IN ('tentative','agreed')"
			}
			query := fmt.Sprintf(`CREATE TRIGGER insight_%[1]s_%[2]s AFTER %[2]s ON %[1]s
 WHEN (SELECT enabled FROM insight_rule)=1 AND %[3]s
 BEGIN
 INSERT INTO insight_event VALUES('%[1]s',new.id,new.revision,1)
 ON CONFLICT(kind,object) DO UPDATE SET revision=excluded.revision,pending=1 WHERE excluded.revision>insight_event.revision;
 END`, table, action, condition)
			if _, err := tx.ExecContext(ctx, query); err != nil {
				return err
			}
		}
	}
	return nil
}

var migrations = []migration{script(initial), script(workspace), script(work), migrateEvents, migrateConnectors, migratePairs, script(archive), migrateBatch, script(fields), script(profiles), script(organizationRelations), script(accessSchema), script(assignmentSchema), script(followupSchema), script(reminderSchema), script(chatSchema), migrateInsights}

const Filename = "workspace.sqlite"

type DB struct {
	*sql.DB
	changes chan struct{}
	host    *WorkspaceHost
}

// Coalesce commits while the desktop is refreshing its projections.
func (d *DB) Changed() {
	select {
	case d.changes <- struct{}{}:
	default:
	}
}
func (d *DB) Changes() <-chan struct{} { return d.changes }

func databaseURI(path string) (string, error) {
	dsn := "file::memory:"
	if path != ":memory:" {
		absolute, err := filepath.Abs(path)
		if err != nil {
			return "", err
		}
		slashPath := filepath.ToSlash(absolute)
		if !strings.HasPrefix(slashPath, "/") {
			slashPath = "/" + slashPath
		}
		uri := url.URL{Scheme: "file", Path: slashPath}
		dsn = uri.String()
	}
	return dsn, nil
}

// OpenSnapshot reads a closed copy without migrating the rollback database.
func OpenSnapshot(path string) (*sql.DB, error) {
	dsn, err := databaseURI(path)
	if err != nil {
		return nil, err
	}
	return sql.Open("sqlite", dsn+"?mode=ro")
}

func Open(ctx context.Context, path string) (*DB, error) {
	return openWorkspace(ctx, path, true)
}
func OpenOffline(ctx context.Context, path string) (*DB, error) {
	return openWorkspace(ctx, path, false)
}
func openWorkspace(ctx context.Context, path string, migrate bool) (*DB, error) {
	dsn, err := databaseURI(path)
	if err != nil {
		return nil, err
	}
	host, err := acquire(path)
	if err != nil {
		return nil, err
	}
	if !migrate {
		dsn += "?mode=rw&"
	} else {
		dsn += "?"
	}
	db, err := sql.Open("sqlite", dsn+"_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=secure_delete(1)")
	if err != nil {
		if host.file != nil {
			err = errors.Join(err, host.file.Close())
		}
		return nil, err
	}
	db.SetMaxOpenConns(1)
	out := &DB{db, make(chan struct{}, 1), host}
	if !migrate {
		var version int
		if e := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); e != nil || version != len(migrations) {
			return nil, errors.Join(errors.New("desktop upgrade required"), e, out.Close())
		}
		return out, nil
	}
	if err := out.migrate(ctx); err != nil {
		return nil, errors.Join(err, out.Close())
	}
	return out, nil
}

// ReportRollback reports a failed rollback without masking the original error.
// A committed or already rolled back transaction needs no further work.
func ReportRollback(tx *sql.Tx, result *error) {
	if err := tx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
		*result = errors.Join(*result, fmt.Errorf("rollback: %w", err))
	}
}

func (db *DB) migrate(ctx context.Context) (err error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer ReportRollback(tx, &err)
	var current int
	if err := tx.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current); err != nil {
		return err
	}
	if current < 0 || current > len(migrations) {
		return fmt.Errorf("unsupported workspace schema %d", current)
	}
	for i := current; i < len(migrations); i++ {
		if err := migrations[i](ctx, tx); err != nil {
			return fmt.Errorf("apply migration %d: %w", i+1, err)
		}
		if _, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", i+1)); err != nil {
			return err
		}
	}
	if err := migrateCanvas(ctx, tx); err != nil {
		return fmt.Errorf("canvas migration: %w", err)
	}
	return tx.Commit()
}

func (db *DB) Check(ctx context.Context) (err error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer ReportRollback(tx, &err)
	result, err := tx.ExecContext(ctx, "INSERT INTO workspace_fts(body) VALUES (?)", "Agent 世界机器人定位")
	if err != nil {
		return err
	}
	id, err := result.LastInsertId()
	if err != nil {
		return err
	}
	for _, word := range []string{"agent", "机器人"} {
		var count int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM workspace_fts WHERE rowid = ? AND workspace_fts MATCH ?", id, word).Scan(&count); err != nil {
			return err
		}
		if count != 1 {
			return fmt.Errorf("FTS5 query %q returned %d rows", word, count)
		}
	}
	return nil
}

func (db *DB) Get(ctx context.Context, key string) (string, error) {
	var value string
	err := db.QueryRowContext(ctx, "SELECT value FROM settings WHERE key = ?", key).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return value, err
}

func (db *DB) Set(ctx context.Context, key, value string) error {
	return SetSetting(ctx, db.DB, key, value)
}

func SetSetting(ctx context.Context, db interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, key, value string) error {
	_, err := db.ExecContext(ctx, "INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
	return err
}
