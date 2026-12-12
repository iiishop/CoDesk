package workspace

import (
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

func TestChatHistoryRestart(t *testing.T) {
	root := t.TempDir()
	open := func() *Agent {
		db, e := store.Open(t.Context(), filepath.Join(root, store.Filename))
		must(t, e)
		a, e := NewAgent(New(t.Context(), db), root, nil)
		must(t, e)
		return a
	}
	a := open()
	history, e := a.GetChatHistory()
	must(t, e)
	if history.SessionID == "" || len(history.Messages) != 0 {
		t.Fatal(history)
	}
	id := history.SessionID
	user := ChatMessage{ID: "u1", Sender: "user", Text: "你好", ScopeLabel: "全局对话", Task: "t1"}
	answer := ChatMessage{ID: "a1", Sender: "assistant", Text: "收到", Task: "t1"}
	for _, m := range []ChatMessage{user, answer, user} {
		must(t, a.AppendChatMessage(id, m))
	}
	user.Text = "changed"
	if !errors.Is(a.AppendChatMessage(id, user), ErrConflict) {
		t.Fatal("replaced duplicate")
	}
	user.Text = "你好"
	bad := ChatMessage{ID: "bad", Sender: "system", Text: "invalid"}
	if a.AppendChatMessage(id, bad) == nil {
		t.Fatal("accepted invalid sender")
	}
	must(t, a.s.db.Close())
	a = open()
	check := func(id string, want ...ChatMessage) {
		t.Helper()
		got, e := a.GetChatHistory()
		must(t, e)
		if got.SessionID != id || !slices.Equal(got.Messages, want) {
			t.Fatal(got)
		}
	}
	check(id, user, answer)
	_, e = a.s.db.Exec("CREATE TEMP TRIGGER fail_clear BEFORE UPDATE ON agent_chat_session BEGIN SELECT RAISE(ABORT,'rollback'); END")
	must(t, e)
	if _, e = a.ClearChatHistory(id); e == nil {
		t.Fatal("masked failed clear")
	}
	check(id, user, answer)
	_, e = a.s.db.Exec("DROP TRIGGER fail_clear")
	must(t, e)
	next, e := a.ClearChatHistory(id)
	must(t, e)
	if next == "" || next == id {
		t.Fatal(next)
	}
	check(next)
	if !errors.Is(a.AppendChatMessage(id, answer), pi.ErrStaleRevision) {
		t.Fatal("late reply")
	}
	must(t, a.AppendChatMessage(next, user))
	if _, e = a.ClearChatHistory(id); !errors.Is(e, pi.ErrStaleRevision) {
		t.Fatal("stale clear", e)
	}
	must(t, a.s.db.Close())
	a = open()
	check(next, user)
	must(t, a.s.db.Close())
}
