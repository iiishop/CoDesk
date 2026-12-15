package workspace

import (
	"github.com/iiishop/CoDesk/internal/access"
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
	q.Audience = members
	q.Sources = refs
	p, e := d.PlanChat(q)
	must(t, e)
	p.Request.Confirmed = true
	_, e = d.Chat(p.Request)
	must(t, e)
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
	_, e = d.PauseChat(d.session, "edit")
	must(t, e)
	if _, e = d.Chat(p.Request); e == nil || len(d.wire) != 0 {
		t.Fatal("stale audience request")
	}

}

func TestFlowScopeIncomplete(t *testing.T) {
	in := scopeInput{Fragments: []scopeFragment{{ID: "1", Kind: "input", Text: "周五回访"}, {ID: "2", Kind: "input", Text: "仅本人", Denied: true}}}
	for _, bad := range []scopeAnswer{
		{"private", []string{"1"}, []string{"2"}},
		{"clarify", []string{"1"}, []string{"2"}},
		{"selected", []string{"1"}, []string{}},
		{"selected", []string{"1"}, []string{"1"}},
		{"selected", []string{"1", "2"}, []string{}},
		{"selected", []string{"1"}, []string{"3"}},
	} {
		if _, _, _, _, err := in.project(make([]flowFragmentKey, 2), bad); err == nil {
			t.Fatal(bad)
		}
	}
}
