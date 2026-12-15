package workitem

import (
	"path/filepath"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/workspace"
)

func TestChatAcceptanceOrder(t *testing.T) {
	for _, first := range []string{"pause", "commit", "rollback"} {
		t.Run(first, func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			root := t.TempDir()
			open := func() (*store.DB, *Service, *workspace.Agent) {
				db, e := store.Open(t.Context(), filepath.Join(root, "flow.db"))
				check(e)
				a, e := workspace.NewAgentWithWork(workspace.New(t.Context(), db), root, nil, Complete)
				check(e)
				return db, New(t.Context(), db), a
			}
			db, s, a := open()
			h, e := a.GetChatHistory()
			check(e)
			id := h.SessionID
			item, e := s.Save(Draft{Title: "走访", Priority: "high", Status: "todo"})
			check(e)
			p, e := a.PreviewChatWork(id, 0, item.Ref)
			check(e)
			if first == "rollback" {
				_, e = db.Exec("CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE ON chat_work WHEN new.state='accepted' BEGIN SELECT raise(ABORT,'receipt failure'); END")
				check(e)
				if _, e = a.ConfirmChatWork(id, p.Ticket, true); e == nil {
					t.Fatal("receipt failure masked")
				}
				got, e := s.Get(item.Ref.ID)
				check(e)
				if got.Ref != item.Ref || got.Status != "todo" {
					t.Fatal(got)
				}
			}
			if first == "commit" {
				_, e = a.ConfirmChatWork(id, p.Ticket, true)
				check(e)
			}
			f, e := a.PauseChat(id, "ime")
			check(e)
			if f.Epoch != 1 {
				t.Fatal(f)
			}
			check(db.Close())
			db, s, a = open()
			defer func() { check(db.Close()) }()
			f, e = a.ChatFlow(id)
			check(e)
			if len(f.Receipts) != 1 || f.Receipts[0].Ticket != p.Ticket {
				t.Fatal(f)
			}
			want := "stopped"
			rev := int64(1)
			if first == "commit" {
				want = "accepted"
				rev++
			}
			if f.Receipts[0].State != want {
				t.Fatal(f)
			}
			r, e := a.ConfirmChatWork(id, p.Ticket, true)
			check(e)
			if r.State != want {
				t.Fatal(r)
			}
			got, e := s.Get(item.Ref.ID)
			check(e)
			if got.Ref.Revision != rev || (got.Status == "done") != (first == "commit") {
				t.Fatal(got)
			}
		})
	}
}
