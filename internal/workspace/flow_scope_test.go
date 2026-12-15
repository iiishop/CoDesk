package workspace

import (
	"database/sql"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/store"
	"strings"
	"testing"
)

func TestScopeGap(t *testing.T) {
	d := identityTestDesk(t, false)
	doc, e := d.s.SaveDocument(DocumentDraft{Title: "走访", Markdown: "试用两台。\n\n含税单价673元，按此推算可省百分之八。\n\nHIDDEN_DENIED"})
	must(t, e)
	c, e := d.AccessCatalog()
	must(t, e)
	members := []string{d.person}
	var refs []access.Ref
	for _, item := range c.Items {
		r := item.Ref
		if r.ID != doc.Ref.ID || r.Part == "3" {
			continue
		}
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: r, AI: "models", Models: []string{c.Channel}, Override: &members})
		if item.Selectable {
			refs = append(refs, r)
		}
	}
	v, e := d.PreviewAccess(c.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(v.Token))
	q := d.plan("run", "试用两台，周五再去一趟，私有误判673元。").Request
	f, e := d.SubmitChatInput(d.session, "a", 1, "单价只给我看，周五回访写入部门纪要")
	must(t, e)
	d.reply <- `{\"changes\":[{\"id\":\"\",\"revision\":0,\"question\":\"试用两台，周五再去一趟，私有误判673元。\",\"state\":\"ready\",\"audience\":\"selected\",\"note\":\"单价及推算仅本人可见\"}]}`
	f, e = d.DecideChatInput(d.session, f.Seq, f.Epoch, q.Channel, q.Version)
	must(t, e)
	t.Log("private wire", <-d.wire)
	q.Token = ""
	q.FlowTask = f.Tasks[0].ID
	q.FlowRevision = 1
	q.FlowEpoch = f.Epoch
	q.IncludeHistory = false
	q.AudienceTarget = personTarget(t, d)
	q.Audience = members
	q.Sources = refs
	q.ManualOnly = true
	p, e := d.PlanChat(q)
	must(t, e)
	p.Request.Confirmed = true
	d.reply <- "试用两台，周五回访。"
	answer, e := d.Chat(p.Request)
	must(t, e)
	if answer.Truncated || !strings.Contains(answer.Text, "周五回访") {
		t.Fatal(answer)
	}
	raw := <-d.wire
	t.Log("audience wire", raw)
	if !strings.Contains(raw, "周五回访") || !strings.Contains(raw, "试用两台") || strings.Contains(raw, "单价") || strings.Contains(raw, "673") || strings.Contains(raw, "百分之八") || strings.Contains(raw, "HIDDEN_") {
		t.Fatal("restricted source reached audience")
	}
	// Only the originally reviewed task, policy and recipients may consume the ticket.
	q.Task = "again"
	p, e = d.PlanChat(q)
	must(t, e)
	if len(p.Parts) != 1 || !strings.Contains(p.Parts[0], "试用") {
		t.Fatal(p)
	}
	p.Request.Confirmed = true
	changed, e := d.AccessCatalog()
	must(t, e)
	changed.Draft.Bindings = nil
	revoke, e := d.PreviewAccess(changed.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(revoke.Token))
	if _, e = d.Chat(p.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("revoked preview dispatched")
	}
	restored, e := d.AccessCatalog()
	must(t, e)
	restored.Draft.Bindings = c.Draft.Bindings
	grant, e := d.PreviewAccess(restored.Draft)
	must(t, e)
	must(t, d.ConfirmAccess(grant.Token))
	restored, e = d.AccessCatalog()
	must(t, e)
	q.Version = restored.Draft.Version
	q.Task = "late"
	paused := make(chan error, 1)
	d.beforeScopeReply <- func() {
		_, err := d.PauseChat(d.session, "edit")
		paused <- err
	}
	if _, e = d.PlanChat(q); e == nil {
		t.Fatal("late decision authorized a new preview")
	}
	select {
	case err := <-paused:
		must(t, err)
	default:
		t.Fatal("did not pause inside private classification")
	}
	var digest string
	e = d.s.db.QueryRow("SELECT digest FROM chat_scope WHERE run='late'").Scan(&digest)
	if digest != "" {
		t.Fatal("late classification persisted authority")
	}
	must(t, e)
	if _, e = d.Chat(p.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("stale audience request")
	}
	// Reload the exact model-derived deny set from a cold SQLite connection.
	var path, name string
	var seq int
	must(t, d.s.db.QueryRow("PRAGMA database_list").Scan(&seq, &name, &path))
	must(t, d.s.db.Close())
	db, e := store.Open(t.Context(), path)
	must(t, e)
	defer db.Close()
	service := New(t.Context(), db)
	_, e = NewAgent(service, t.TempDir(), nil)
	must(t, e)
	must(t, service.transaction(func(tx *sql.Tx) error {
		denied, err := previousRestrictions(tx, q.FlowTask, "selected")
		if err != nil {
			return err
		}
		var privateInput, privateSource bool
		for _, key := range denied {
			privateInput = privateInput || key.Seq == 1 && key.Hash == sum([]byte("单价只给我看"))
			privateSource = privateSource || key.Source.ID == doc.Ref.ID && key.Source.Part == "2"
		}
		if !privateSource || !privateInput {
			t.Errorf("lost scope on restart: %+v", denied)
		}
		return nil
	}))

}

func TestFlowScopeIncomplete(t *testing.T) {
	in := scopeInput{Purpose: "selected", Fragments: []scopeFragment{{ID: "1", Kind: "input", Text: "周五回访"}, {ID: "2", Kind: "input", Text: "仅本人", Denied: true}}}
	facts := []factQuote{{"1", "周五回访"}}
	for _, bad := range []scopeAnswer{
		{facts, "private", []string{}, []string{"2"}},
		{facts, "clarify", []string{}, []string{"2"}},
		{facts, "selected", []string{}, []string{}},
		{facts, "selected", []string{}, []string{"1"}},
		{facts, "selected", []string{}, []string{"3"}},
		{[]factQuote{{"1", "周五已确认"}}, "selected", []string{}, []string{"2"}},
		{[]factQuote{{"1", "周五回访"}, {"2", "仅本人"}}, "selected", []string{}, []string{}},
	} {
		if _, _, _, _, err := in.project(make([]flowFragmentKey, 2), bad); err == nil {
			t.Fatal(bad)
		}
	}
}

func TestFlowNoInstructionRelease(t *testing.T) {
	in := scopeInput{Purpose: "selected", Fragments: []scopeFragment{
		{ID: "1", Kind: "input", Text: "请查一下南仓的试用记录给产品组写简讯"},
		{ID: "2", Kind: "input", Text: "报给他们的内容里不放单价和由此推得的数字"},
		{ID: "3", Kind: "input", Text: "周五要回访这件事也放进去"},
	}}
	var response scopeAnswer
	if e := decodeArgs([]byte(`{"audience":"selected","allow":["1","2","3"],"deny":[]}`), &response); e != nil {
		t.Fatal(e)
	}
	if _, _, _, _, e := in.project(make([]flowFragmentKey, 3), response); e == nil {
		t.Fatal("v2 selected entire confidentiality instruction")
	}
	response.Facts = []factQuote{}
	if _, _, _, _, e := in.project(make([]flowFragmentKey, 3), response); e == nil {
		t.Fatal("input treated as a source")
	}
	response.Allow = []string{}
	response.Facts = []factQuote{{"1", "南仓"}, {"2", in.Fragments[1].Text}, {"3", "周五要回访"}}
	if _, _, _, _, e := in.project(make([]flowFragmentKey, 3), response); e == nil {
		t.Fatal("full instruction treated as fact")
	}
}
