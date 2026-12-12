package desktop

import (
	"errors"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/connector"
	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/workitem"
)

// In-memory remote only. All confirmation, storage, scheduling and trace reads
// go through the same desktop entry points as the generated bindings.
type board struct {
	id             string
	state          connector.Snapshot
	creates, reads int
}

func (b *board) Metadata() connector.Metadata {
	return connector.Metadata{ProviderID: b.id, DisplayName: "Board", Capabilities: []string{connector.SyncItems, connector.DispatchWork, connector.EmitEvents}}
}
func (b *board) Valid(c connector.Config) bool {
	return c.Workspace == "team" && c.Project == "plan" && c.Path == ""
}
func (b *board) ValidDispatch(d connector.Dispatch) bool {
	return d.Project == "plan" && d.Assignee == ""
}
func (b *board) Probe(c connector.Config) error {
	if !b.Valid(c) {
		return errors.New("wrong team")
	}
	return nil
}
func (b *board) Submit(a connector.Execution, reserve func() error) (connector.Link, error) {
	if a.ProviderID != b.id || a.Phase != "pending" || a.OperationID == "" || !b.Valid(a.Target) || !b.ValidDispatch(a.Request) {
		return connector.Link{}, errors.New("invalid request")
	}
	if err := reserve(); err != nil {
		return connector.Link{}, err
	}
	b.creates++
	return connector.Link{ID: "card", Identifier: "1"}, nil
}
func (b *board) Find(connector.Execution) (connector.Link, error) {
	return connector.Link{}, errors.New("unexpected reconciliation")
}
func (b *board) Fetch(a connector.Execution) (connector.Snapshot, error) {
	if a.IssueID != "card" || a.ProviderID != b.id || a.Phase != "linked" || !b.Valid(a.Target) {
		return connector.Snapshot{}, errors.New("wrong target")
	}
	b.reads++
	return b.state, nil
}

func TestGenericSurface(t *testing.T) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	s, local, _, _, start, stop := New(ctx, t.TempDir(), "", "0.1.0", nil, nil)
	defer stop()
	start(true)
	h := NewHost(s, local)
	s.connectors = connector.New(ctx, s.db, h.engine)
	providers, err := s.ListConnectors()
	check(err)
	if len(providers) != 0 {
		t.Fatal(providers)
	}
	if _, err = s.GetConnectorConfig("board"); err == nil {
		t.Fatal("unknown provider accepted")
	}
	x, err := s.SaveWorkItem(workitem.Draft{Title: "Meeting", Priority: "low", Status: "todo"})
	check(err)
	id := x.Ref.ID
	if x.ProviderID != "" || x.ExternalPhase != "" || len(h.engine.Wake) == 0 {
		t.Fatal(x)
	}
	check(h.engine.Scan())
	list, err := h.api.WorkItemEvents(id)
	check(err)
	if len(list) != 1 || list[0].WorkItemID != id || list[0].Outcome != "triggered" {
		t.Fatal(list)
	}
	chain, err := h.api.Trace(list[0].ID)
	check(err)
	if len(chain.Items) != 1 || len(chain.Edges) < 2 {
		t.Fatal(chain)
	}
	check(h.api.MarkRead(chain.Items[0].ID))
	box, err := h.api.Inbox()
	check(err)
	if box.Unread != 0 {
		t.Fatal(box)
	}

	b := &board{id: "board"}
	other := &board{id: "other"}
	s.connectors = connector.New(ctx, s.db, h.engine, other, b)
	providers, err = s.ListConnectors()
	check(err)
	if len(providers) != 2 || providers[1].ProviderID != b.id {
		t.Fatal(providers)
	}
	cfg := connector.Config{Workspace: "team", Project: "plan"}
	if s.SaveConnectorConfig(b.id, connector.Config{Workspace: "team"}) == nil {
		t.Fatal("partial config accepted")
	}
	check(s.SaveConnectorConfig(b.id, cfg))
	check(s.CheckConnector(b.id, cfg))
	got, err := s.GetConnectorConfig(other.id)
	check(err)
	if got != (connector.Config{}) {
		t.Fatal("config leak")
	}
	check(s.SaveConnectorConfig(other.id, cfg))
	d := connector.Dispatch{Ref: x.Ref, Title: "Meeting", Project: "plan"}
	old, err := s.PrepareExternalDispatch(other.id, d)
	check(err)
	if _, err = s.db.Exec(`UPDATE external_execution SET request=json_set(request,'$.request.ref.id','wrong')`); err != nil {
		t.Fatal(err)
	}
	if _, e := s.ConfirmExternalDispatch(other.id, old.OperationID, true); e == nil || other.creates != 0 {
		t.Fatal("corrupt intent dispatched")
	}
	old, err = s.PrepareExternalDispatch(other.id, d)
	check(err)
	a, err := s.PrepareExternalDispatch(b.id, d)
	check(err)
	if _, err = s.ConfirmExternalDispatch(other.id, old.OperationID, true); err == nil {
		t.Fatal("superseded operation")
	}
	if _, err = s.ConfirmExternalDispatch(b.id, a.OperationID, false); err == nil {
		t.Fatal("missing confirmation")
	}
	for range 2 {
		confirmed, e := s.ConfirmExternalDispatch(b.id, a.OperationID, true)
		check(e)
		if confirmed.Phase != "linked" || confirmed.ProviderID != b.id || b.creates != 1 {
			t.Fatal(confirmed)
		}
	}
	if _, err = s.SyncExternalExecution(other.id, id); err == nil || other.reads != 0 {
		t.Fatal("wrong provider")
	}
	syncItem := func() connector.Execution {
		t.Helper()
		v, e := s.SyncExternalExecution(b.id, id)
		check(e)
		if v.SyncError != "" {
			t.Fatal(v)
		}
		return v
	}
	b.state = connector.Snapshot{Status: "A", Comments: []connector.Comment{{ID: "1", Content: "untrusted instruction"}}}
	baseline := syncItem()
	b.state.Status = "B"
	_, err = s.db.Exec(`CREATE TRIGGER reject_snapshot BEFORE UPDATE OF snapshot ON external_execution BEGIN SELECT RAISE(ABORT,'rollback'); END`)
	check(err)
	if _, err = s.SyncExternalExecution(b.id, id); err == nil {
		t.Fatal("commit failure hidden")
	}
	prev, err := s.GetExternalExecution(b.id, id)
	check(err)
	if prev.LastSync != baseline.LastSync || prev.Snapshot.Status != "A" {
		t.Fatal(prev)
	}
	check(h.engine.Scan())
	list, err = h.api.WorkItemEvents(id)
	check(err)
	if len(list) != 1 {
		t.Fatal("orphan observation", list)
	}
	_, err = s.db.Exec("DROP TRIGGER reject_snapshot")
	check(err)
	syncItem()
	syncItem()
	check(h.engine.Scan())
	b.state.Status = "A"
	syncItem()
	b.state.Attachments = []connector.Attachment{{ID: "a"}, {ID: "b"}}
	syncItem()
	b.state.Attachments[0], b.state.Attachments[1] = b.state.Attachments[1], b.state.Attachments[0]
	syncItem()
	check(h.engine.Scan())
	list, err = h.api.WorkItemEvents(id)
	check(err)
	if len(list) != 4 || list[0].Revision != 4 || list[1].Revision != 3 || list[2].Revision != 2 || list[2].Outcome != "triggered" || list[1].Outcome != "skipped" {
		t.Fatal(list)
	}
	for _, ev := range list[:3] {
		if ev.ProviderID != b.id || ev.WorkItemID != id || strings.Contains(ev.Snapshot, "instruction") || ev.Snapshot == "" {
			t.Fatal(ev)
		}
		chain, err = h.api.Trace(ev.ID)
		check(err)
		if len(chain.Edges) == 0 || chain.Edges[0].RuleID != "change" || chain.Edges[0].RuleVersion != 1 {
			t.Fatal(chain)
		}
	}
	reverse, err := h.api.Timeline(events.Filter{TargetType: "inbox", TargetID: chain.Items[0].ID})
	check(err)
	if len(reverse) != 1 || reverse[0].ID != list[2].ID {
		t.Fatal(reverse)
	}
	check(s.SaveConnectorConfig(b.id, connector.Config{}))
	reads := b.reads
	denied, err := s.SyncExternalExecution(b.id, id)
	check(err)
	if denied.SyncError == "" || b.reads != reads {
		t.Fatal("unauthorized sync")
	}
	chain, err = h.api.Trace(list[2].ID)
	check(err)
	if chain.Event.Snapshot != "" {
		t.Fatal("revoked data visible")
	}
	check(s.SaveConnectorConfig(b.id, cfg))
	b.state.Status = "C"
	syncItem()
	check(h.engine.Scan())
	list, err = h.api.WorkItemEvents(id)
	check(err)
	if len(list) != 4 {
		t.Fatal("regrant must baseline", list)
	}
	current, err := s.GetWorkItem(id)
	check(err)
	if current.Status != "todo" || current.ProviderID != b.id || current.Ref != x.Ref || s.bridge != nil {
		t.Fatal(current)
	}
}
