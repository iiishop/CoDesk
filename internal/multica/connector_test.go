package multica

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/connector"
	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workitem"
	"github.com/iiishop/CoDesk/internal/workspace"
)

const wid = "11111111-1111-1111-1111-111111111111"
const pid = "22222222-2222-2222-2222-222222222222"
const iid = "33333333-3333-3333-3333-333333333333"

func TestMain(m *testing.M) {
	if path := os.Getenv("CODESK_TEST_MULTICA"); path != "" {
		mock(path, os.Args[1:])
		return
	}
	os.Exit(m.Run())
}
func mock(path string, args []string) {
	fmt.Fprintln(os.Stderr, "warning private-token")
	if os.Getenv("MULTICA_WORKSPACE_ID") != wid || os.Getenv("OFFLINE_TEST") == "yes" {
		os.Exit(2)
	}
	if args[0] == "--version" {
		fmt.Println("multica 0.13.0 (commit: 35b54a374)")
		return
	}
	if !strings.HasSuffix(strings.Join(args, " "), "--output json") {
		os.Exit(2)
	}
	flag := func(name string) string {
		for i, a := range args {
			if a == name {
				return args[i+1]
			}
		}
		return ""
	}
	send := func(v any) {
		if e := json.NewEncoder(os.Stdout).Encode(v); e != nil {
			panic(e)
		}
	}
	issue := func() map[string]any {
		b, e := os.ReadFile(path)
		if e != nil {
			panic(e)
		}
		return map[string]any{"id": iid, "workspace_id": wid, "project_id": pid, "description": string(b), "identifier": "T-1", "status": "cancelled", "revision": 2, "attachments": []any{map[string]any{"id": "a", "filename": "a.txt", "size_bytes": 3}}}
	}
	switch args[0] + " " + args[1] {
	case "workspace get":
		send(map[string]string{"id": wid})
	case "project get":
		if args[2] != pid {
			os.Exit(2)
		}
		send(map[string]string{"id": pid, "workspace_id": wid})
	case "issue create":
		b, e := os.ReadFile(flag("--description-file"))
		if e != nil || flag("--project") != pid || flag("--title") != "dispatch" || flag("--assignee-id") != wid || !strings.Contains(string(b), "验收") {
			os.Exit(2)
		}
		if _, e = os.Stat(path); e == nil {
			if e = os.WriteFile(path+".duplicate", b, 0600); e != nil {
				panic(e)
			}
			os.Exit(2)
		}
		if e = os.WriteFile(path, b, 0600); e != nil {
			panic(e)
		}
		if os.Getenv("LOSE_TEST") == "yes" {
			os.Exit(1)
		}
		send(issue())
	case "issue search":
		if flag("--project") != pid || !strings.Contains(issue()["description"].(string), args[2]) {
			os.Exit(2)
		}
		if os.Getenv("WRONG_TEST") == "yes" {
			r := issue()
			r["description"] = "unrelated\n" + marker(args[2])
			send(map[string]any{"issues": []any{r}})
			return
		}
		send(map[string]any{"issues": []any{issue()}})
	case "issue get":
		if args[2] != iid {
			os.Exit(2)
		}
		send(issue())
	case "issue comment":
		fmt.Println(`[{"id":"c","content":"review","revision":1}]`)
	case "issue runs":
		fmt.Printf(`[{"id":"r","issue_id":"%s","status":"running"}]`, iid)
	case "issue pull-requests":
		if os.Getenv("BAD_TEST") == "yes" {
			fmt.Println("{}")
			return
		}
		fmt.Println(`{"pull_requests":[{"id":"p","html_url":"https://github.com/example/demo/pull/1","state":"open"}]}`)
	default:
		os.Exit(2)
	}
}

func TestDispatch(t *testing.T) {
	for _, loss := range []string{"yes", "no"} {
		t.Run(loss, func(t *testing.T) {
			check := func(e error) {
				t.Helper()
				if e != nil {
					t.Fatal(e)
				}
			}
			ctx := t.Context()
			path := filepath.Join(t.TempDir(), "created")
			t.Setenv("CODESK_TEST_MULTICA", path)
			t.Setenv("LOSE_TEST", loss)
			t.Setenv("GORACE", "atexit_sleep_ms=0")
			cli, e := os.Executable()
			check(e)
			db, e := store.Open(ctx, path+".db")
			check(e)
			defer func() { check(db.Close()) }()
			s, e := connector.New(ctx, db, events.New(db), New(ctx)).Provider("multica")
			check(e)
			cfg := Config{Path: cli, Workspace: wid, Project: pid}
			check(s.Configure(cfg))
			check(s.Probe(cfg))
			w := workitem.New(ctx, db)
			x, e := w.Save(workitem.Draft{Title: "local", Status: "todo", Priority: "low"})
			check(e)
			d := Dispatch{Ref: x.Ref, Title: "dispatch", Description: "验收", Project: pid, Assignee: wid}
			a, e := s.Prepare(d)
			check(e)
			if _, e = s.Confirm(a.OperationID, false); e == nil {
				t.Fatal("missing consent")
			}
			if _, e = os.Stat(path); !os.IsNotExist(e) {
				t.Fatal("premature create")
			}
			x, e = w.Save(x.Draft)
			check(e)
			if _, e = s.Confirm(a.OperationID, true); e == nil {
				t.Fatal("stale intent")
			}
			d.Ref = x.Ref
			a, e = s.Prepare(d)
			check(e)
			a, e = s.Confirm(a.OperationID, true)
			check(e)
			if loss == "yes" {
				if err := workspace.New(ctx, db).DeleteObject(x.Ref); err == nil || !strings.Contains(err.Error(), "submission_unknown") {
					t.Fatal("unknown deletion", err)
				}
				if _, err := db.Exec(`UPDATE external_execution SET request=json_remove(request,'$.providerId') WHERE operation_id=?`, a.OperationID); err != nil {
					t.Fatal(err)
				}
				if a.Phase != "submission_unknown" {
					t.Fatal(a)
				}
				check(db.Close())
				db, e = store.Open(ctx, path+".db")
				check(e)
				s, e = connector.New(ctx, db, events.New(db), New(ctx)).Provider("multica")
				check(e)
				w = workitem.New(ctx, db)
				t.Setenv("WRONG_TEST", "yes")
				wrong, e := s.Sync(x.Ref.ID)
				check(e)
				if wrong.Phase != "submission_unknown" || wrong.IssueID != "" {
					t.Fatal("accepted unrelated description")
				}
				t.Setenv("WRONG_TEST", "no")
			} else if a.Phase != "linked" {
				t.Fatal(a)
			}
			if _, e = s.Prepare(d); e == nil {
				t.Fatal("duplicate prepare")
			}
			a, e = s.Confirm(a.OperationID, true)
			check(e)
			a, e = s.Sync(x.Ref.ID)
			check(e)
			if a.Phase != "linked" || a.IssueID != iid || a.LastSync == "" || a.SyncError != "" || a.Snapshot.Status != "cancelled" || a.Snapshot.Runs[0].Status != "running" || a.Snapshot.Comments[0].Content != "review" || a.Snapshot.Attachments[0].Filename != "a.txt" || a.Snapshot.PRs[0].State != "open" {
				t.Fatal(a)
			}
			t.Setenv("BAD_TEST", "yes")
			partial, e := s.Sync(x.Ref.ID)
			check(e)
			if partial.SyncError == "" || partial.LastSync != a.LastSync || len(partial.Snapshot.PRs) != 1 {
				t.Fatal(partial)
			}
			t.Setenv("BAD_TEST", "no")
			t.Setenv("OFFLINE_TEST", "yes")
			b, e := s.Sync(x.Ref.ID)
			check(e)
			if b.SyncError == "" || strings.Contains(b.SyncError, "private-token") || b.LastSync != a.LastSync || b.Snapshot.Status != "cancelled" {
				t.Fatal(b)
			}
			t.Setenv("OFFLINE_TEST", "no")
			loop, cancel := context.WithCancel(ctx)
			s.Sweep(loop, time.Now())
			cancel()
			b, e = s.Get(x.Ref.ID)
			check(e)
			if b.SyncError != "" || b.LastSync == a.LastSync {
				t.Fatal(b)
			}
			x, e = w.Get(x.Ref.ID)
			check(e)
			if x.Status != "todo" || x.ExternalPhase != "linked" {
				t.Fatal(x)
			}
			if _, e = os.Stat(path + ".duplicate"); !os.IsNotExist(e) {
				t.Fatal("duplicate create")
			}
		})
	}
}
