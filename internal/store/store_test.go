package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func TestMigrationReopenAndFTS(t *testing.T) {
	path := filepath.Join(t.TempDir(), "workspace.sqlite")
	for range 2 {
		db, err := Open(context.Background(), path)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Check(context.Background()); err != nil {
			t.Fatal(err)
		}
		if err := db.Set(context.Background(), "node.path", "fixture"); err != nil {
			t.Fatal(err)
		}
		got, err := db.Get(context.Background(), "node.path")
		if err != nil || got != "fixture" {
			t.Fatalf("persisted setting = %q, %v", got, err)
		}
		db.Close()
	}
}

func TestVersionOneMigrationPreservesSettings(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "工作区 A#.sqlite")
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = legacy.ExecContext(ctx, initial+"PRAGMA user_version=1; INSERT INTO settings VALUES ('node.path','keep-me')"); err != nil {
		legacy.Close()
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	value, err := db.Get(ctx, "node.path")
	if err != nil || value != "keep-me" {
		t.Fatalf("settings changed: %q %v", value, err)
	}
	var version, foreignKeys int
	if err = db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 17 {
		t.Fatalf("schema version = %d %v", version, err)
	}
	if err = db.QueryRow("PRAGMA foreign_keys").Scan(&foreignKeys); err != nil || foreignKeys != 1 {
		t.Fatalf("foreign keys = %d %v", foreignKeys, err)
	}
}

func TestReportRollback(t *testing.T) {
	db, err := Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	// End SQLite's transaction behind database/sql so the driver's rollback fails.
	if _, err = tx.Exec("ROLLBACK"); err != nil {
		t.Fatal(err)
	}
	original := errors.New("write failed")
	result := original
	ReportRollback(tx, &result)
	if !errors.Is(result, original) || !strings.Contains(result.Error(), "rollback:") {
		t.Fatalf("lost failure: %v", result)
	}
	previous := result
	ReportRollback(tx, &result)
	if result != previous {
		t.Fatalf("finished transaction: %v", result)
	}
}

func TestCanvasMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), Filename)
	for range 2 {
		db, err := Open(t.Context(), path)
		if err != nil {
			t.Fatal(err)
		}
		for _, table := range []string{"canvas", "canvas_element", "canvas_history", "canvas_op", "asset", "asset_ref"} {
			var count int
			if err = db.QueryRow("SELECT count(*) FROM " + table).Scan(&count); err != nil {
				t.Fatal(err)
			}
		}
		if err = db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestEventsUpgrade(t *testing.T) {
	db, err := Open(t.Context(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, table := range []string{"local_event", "trigger_rule", "schedule", "delivery", "inbox", "event_trace"} {
		var n int
		if err = db.QueryRow("select count(*) from sqlite_master where type='table' and name=?", table).Scan(&n); err != nil || n != 1 {
			t.Fatalf("missing %s: %v", table, err)
		}
	}
}

func TestEventMigrationReentry(t *testing.T) {
	db, err := Open(t.Context(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("INSERT INTO exchange(id,revision,title,body,occurred_at,context,pending_revision) VALUES('x',1,'t','b','','',4)"); err != nil {
		t.Fatal(err)
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if err = migrateConnectors(t.Context(), tx); err != nil {
		t.Fatal(err)
	}
	if err = migrateEvents(t.Context(), tx); err != nil {
		t.Fatal(err)
	}
	var n int
	if err = tx.QueryRow("SELECT pending_revision FROM exchange WHERE id='x'").Scan(&n); err != nil || n != 4 {
		t.Fatal(n, err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceUpgradeToV9(t *testing.T) {
	for _, from := range []string{"v2", "v3", "v4"} {
		t.Run(from, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), Filename)
			legacy, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			schema := initial + workspace + `
   INSERT INTO exchange(id,revision,title,body,occurred_at,context) VALUES ('e',1,'legacy','body','','');
   PRAGMA user_version=2;`
			if from != "v2" {
				schema += work + `
    INSERT INTO work_item(id,revision,title,goal,acceptance,status,priority,created_at,updated_at)
    VALUES ('i',1,'keep','','','todo','medium','','');
    INSERT INTO external_execution(item,operation_id,request,phase) VALUES ('i','op','{}','submission_unknown');
    PRAGMA user_version=3;`
				schema += `INSERT INTO settings VALUES ('multica.config','{"path":"keep"}');`
				if from == "v4" {
					schema += `ALTER TABLE exchange ADD COLUMN pending_revision INTEGER NOT NULL DEFAULT 0; ALTER TABLE exchange ADD COLUMN organized_revision INTEGER NOT NULL DEFAULT 0;` + eventSchema + "PRAGMA user_version=4;"
				}
			}
			_, err = legacy.Exec(schema)
			if err = errors.Join(err, legacy.Close()); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				db, err := Open(t.Context(), path)
				if err != nil {
					t.Fatal(err)
				}
				var version int
				if err = db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 17 {
					t.Fatalf("version %d: %v", version, err)
				}
				var pending, organized, events, items int
				err = db.QueryRow(`SELECT pending_revision,organized_revision,(SELECT count(*) FROM local_event),
    (SELECT count(*) FROM work_item) FROM exchange WHERE id='e' AND body='body'`).Scan(&pending, &organized, &events, &items)
				if err != nil || pending != 0 || organized != 0 || events != 0 {
					t.Fatalf("legacy exchange %d/%d events %d: %v", pending, organized, events, err)
				}
				if from != "v2" {
					var phase string
					if c, e := db.Get(t.Context(), "multica.config"); e != nil || c != `{"path":"keep"}` {
						t.Fatal(c, e)
					}
					err = db.QueryRow(`SELECT phase FROM external_execution JOIN search_projection ON kind='work_item' AND id=item WHERE external_provider='multica' AND operation_id='op' AND title='keep'`).Scan(&phase)
					if err != nil || items != 1 || phase != "submission_unknown" {
						t.Fatalf("M3 state %d %q: %v", items, phase, err)
					}
				} else if items != 0 {
					t.Fatal("unexpected work items")
				}
				if err = db.Close(); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

func TestProfileMigrationFromNine(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), Filename)
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := old.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range migrations[:9] {
		if err = m(ctx, tx); err != nil {
			t.Fatal(err)
		}
	}
	_, err = tx.Exec(`PRAGMA user_version=9;
 INSERT INTO entity VALUES ('p',2,'person','李',NULL,0),('old',2,'person','Lee','p',0);
 INSERT INTO entity_alias VALUES ('old','Li','li','work','source','','');
 INSERT INTO work_item VALUES ('w',1,'work','','','p','todo','none','','',0);`)
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err = old.Close(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		db, err := Open(ctx, path)
		if err != nil {
			t.Fatal(err)
		}
		var n int
		if err = db.QueryRow(`SELECT count(*) FROM entity e JOIN entity_alias a ON e.id=a.entity_id WHERE redirect_to='p' AND alias='Li' AND bio=''`).Scan(&n); err != nil || n != 1 {
			t.Fatal(n, err)
		}
		if err = db.QueryRow("SELECT count(*) FROM pragma_foreign_key_check").Scan(&n); err != nil || n != 0 {
			t.Fatal(n, err)
		}
		if _, err = db.Exec("UPDATE entity SET deleted=1 WHERE id='p'"); err == nil {
			t.Fatal("lost owner protection")
		}
		if _, err = db.Exec("UPDATE entity SET revision=revision+1 WHERE id='p'"); err != nil {
			t.Fatal(err)
		}
		if err = db.QueryRow("SELECT head_rev FROM object_ref WHERE kind='entity' AND id='p'").Scan(&n); err != nil || n != 3+i {
			t.Fatal(n, err)
		}
		if err = db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAccessUpgradeRecovery(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), Filename)
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := legacy.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range migrations[:11] {
		if err = m(ctx, tx); err != nil {
			t.Fatal(err)
		}
	}
	_, err = tx.Exec(`PRAGMA user_version=11;
 INSERT INTO document VALUES('doc',1,0);
 INSERT INTO document_revision VALUES('doc',1,'old','original','now');
 INSERT INTO evidence VALUES('e','document','doc',1,0,8,'now');
 CREATE TABLE access_epoch(conflict INTEGER);`)
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	if db, err := Open(ctx, path); err == nil {
		db.Close()
		t.Fatal("upgrade ignored schema collision")
	}
	legacy, err = sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	var ok bool
	if err = legacy.QueryRow(`SELECT user_version=11 AND NOT EXISTS(SELECT 1 FROM sqlite_master WHERE name='access_policy') FROM pragma_user_version`).Scan(&ok); err != nil || !ok {
		t.Fatal("partial migration", err)
	}
	if _, err = legacy.Exec("DROP TABLE access_epoch"); err != nil {
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		db, err := Open(ctx, path)
		if err != nil {
			t.Fatal(err)
		}
		if err = db.QueryRow(`SELECT count(*)=1 AND (SELECT count(*) FROM access_policy WHERE policy='{}')=1
 FROM document_revision d JOIN evidence e ON e.source_id=d.document_id AND e.source_revision=d.revision
 WHERE markdown='original' AND e.id='e' AND end_byte=8`).Scan(&ok); err != nil || !ok {
			t.Fatal("lost original, reference or private default", err)
		}
		if err = db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAssignmentUpgradeRollback(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), Filename)
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Close()
	tx, err := legacy.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range migrations[:12] {
		if err = step(ctx, tx); err != nil {
			t.Fatal(err)
		}
	}
	_, err = tx.Exec(`PRAGMA user_version=12;
 INSERT INTO work_item VALUES('legacy',4,'旧事项','','',NULL,'todo','none','','',0);
 INSERT INTO proposal_batch VALUES('before','task','desktop',1,'pending','digest',NULL);
 CREATE TABLE assignment_line(t TEXT)`)
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if db, err := Open(ctx, path); err == nil {
		db.Close()
		t.Fatal("migration conflict ignored")
	}
	var ok bool
	if err = legacy.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version)=12 AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='assignment_source')`).Scan(&ok); err != nil || !ok {
		t.Fatal("partial migration", err)
	}
	if _, err = legacy.Exec("DROP TABLE assignment_line"); err != nil {
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		db, err := Open(ctx, path)
		if err != nil {
			t.Fatal(err)
		}
		err = db.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version)=17
 AND EXISTS(SELECT 1 FROM work_item WHERE revision=4 AND title='旧事项')
 AND EXISTS(SELECT 1 FROM proposal_batch WHERE id='before' AND digest='digest')
 AND (SELECT count(*) FROM access_policy)=1 AND NOT EXISTS(SELECT 1 FROM assignment_live)`).Scan(&ok)
		if err = errors.Join(err, db.Close()); err != nil || !ok {
			t.Fatal("lost legacy data", err)
		}
	}
}

func TestFollowUpgradeRollback(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), Filename)
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Close()
	tx, err := legacy.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range migrations[:13] {
		if err = step(ctx, tx); err != nil {
			t.Fatal(err)
		}
	}
	_, err = tx.Exec(`PRAGMA user_version=13;
 INSERT INTO work_item VALUES('w',4,'原事项','','',NULL,'todo','none','','',0);
 INSERT INTO conversation_message VALUES('m','m',0,'原话','');
 INSERT INTO proposal_batch VALUES('b','task','assignment',2,'applied','digest',NULL);
 INSERT INTO proposal_item VALUES('b','x',0,'{"assignment":{"kind":"work","due":"2026-12-18"}}','applied');
 INSERT INTO assignment_source VALUES('m','s','m','task','UTC','assignment','b');
 INSERT INTO assignment_line VALUES('b','x','w',NULL,0);
 CREATE TABLE assignment_event(fault TEXT)`)
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if db, e := Open(ctx, path); e == nil {
		db.Close()
		t.Fatal("ignored conflict")
	}
	var ok bool
	if err = legacy.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version)=13 AND NOT EXISTS(SELECT 1 FROM pragma_table_info('assignment_line') WHERE name='current_data')`).Scan(&ok); err != nil || !ok {
		t.Fatal("partial migration", err)
	}
	if _, err = legacy.Exec("DROP TABLE assignment_event"); err != nil {
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		db, e := Open(ctx, path)
		if e != nil {
			t.Fatal(e)
		}
		e = db.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version)=17 AND EXISTS(SELECT 1 FROM assignment_live WHERE work='w' AND revision=4 AND data->>'$.due'='2026-12-18' AND source='m') AND NOT EXISTS(SELECT 1 FROM assignment_event)`).Scan(&ok)
		if e = errors.Join(e, db.Close()); e != nil || !ok {
			t.Fatal("lost v13 data", e)
		}
	}
}

func TestReminderUpgradeRollback(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), Filename)
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Close()
	tx, err := legacy.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range migrations[:14] {
		if err = m(ctx, tx); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = tx.Exec(`PRAGMA user_version=14;
 UPDATE event_settings SET quiet_start='17:30';
 INSERT INTO schedule(source_key,rule_id,subject_type,subject_id,revision,snapshot,slot,next_fire_at) VALUES('legacy','daily','exchange','x',2,'pending','day',1);
 CREATE TABLE personal_brief(fault TEXT)`); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if db, err := Open(ctx, path); err == nil {
		db.Close()
		t.Fatal("ignored migration fault")
	}
	var ok bool
	if err = legacy.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version)=14 AND NOT EXISTS(SELECT 1 FROM trigger_rule WHERE id='brief') AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='reminder_rules')`).Scan(&ok); err != nil || !ok {
		t.Fatal("partial upgrade", err)
	}
	if _, err = legacy.Exec("DROP TABLE personal_brief"); err != nil {
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		db, err := Open(ctx, path)
		if err != nil {
			t.Fatal(err)
		}
		err = db.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version)=17 AND (SELECT quiet_start FROM event_settings)='17:30'
 AND EXISTS(SELECT 1 FROM schedule WHERE source_key='legacy' AND state='pending') AND (SELECT count(*) FROM reminder_rules)=1
 AND NOT EXISTS(SELECT 1 FROM trigger_rule WHERE id IN ('brief','reminder') AND enabled)`).Scan(&ok)
		if err = errors.Join(err, db.Close()); err != nil || !ok {
			t.Fatal("lost v14 data", err)
		}
	}
}

func TestChatUpgradeRollback(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), Filename)
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Close()
	tx, err := legacy.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range migrations[:15] {
		if err = m(ctx, tx); err != nil {
			t.Fatal(err)
		}
	}
	_, err = tx.Exec(`PRAGMA user_version=15;
 INSERT INTO proposal_batch VALUES('kept','first','desktop',7,'applied','digest',NULL);
 INSERT INTO conversation_message VALUES('evidence','kept',0,'合成原话','2026-12-13');
 CREATE TABLE agent_chat_receipt(fault TEXT)`)
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if db, e := Open(ctx, path); e == nil {
		db.Close()
		t.Fatal("fault ignored")
	}
	var version int
	if err = legacy.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 15 {
		t.Fatal(version, err)
	}
	if _, err = legacy.Exec("DROP TABLE agent_chat_receipt"); err != nil {
		t.Fatal(err)
	}
	if err = legacy.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		db, e := Open(ctx, path)
		if e != nil {
			t.Fatal(e)
		}
		var ok bool
		e = db.QueryRow(`SELECT (SELECT user_version FROM pragma_user_version)=17
 AND EXISTS(SELECT 1 FROM proposal_batch b JOIN conversation_message m ON m.session_id=b.id
 WHERE b.task='first' AND b.rev=7 AND b.state='applied' AND m.body='合成原话')
 AND NOT EXISTS(SELECT 1 FROM agent_chat_receipt)`).Scan(&ok)
		if e = errors.Join(e, db.Close()); e != nil || !ok {
			t.Fatal("lost approved source", e)
		}
	}
}
