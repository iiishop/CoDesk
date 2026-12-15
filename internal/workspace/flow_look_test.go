package workspace

import (
	"github.com/iiishop/CoDesk/internal/access"
	"strings"
	"testing"
)

func TestLookupScopeGap(t *testing.T) {
	d := identityTestDesk(t, false)
	doc, e := d.s.SaveDocument(DocumentDraft{Title: "走访", Markdown: "南仓试用两台。\n\n南仓含税单价673元，按此推算可省百分之八。\n\nHIDDEN_DENIED"})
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
	q := d.plan("run", "南仓试用两台，周五再去一趟，私有误判673元。").Request
	f, e := d.SubmitChatInput(d.session, "a", 1, "单价只给我看，周五回访写入部门纪要")
	must(t, e)
	d.reply <- `{\"changes\":[{\"id\":\"\",\"revision\":0,\"question\":\"南仓试用两台，周五再去一趟，私有误判673元。\",\"state\":\"ready\",\"audience\":\"selected\",\"note\":\"单价及推算仅本人可见\"}]}`
	f, e = d.DecideChatInput(d.session, f.Seq, f.Epoch, q.Channel, q.Version)
	must(t, e)
	t.Log("private wire", <-d.wire)
	q.Token = ""
	q.FlowTask = f.Tasks[0].ID
	q.FlowRevision = 1
	q.FlowEpoch = f.Epoch
	q.IncludeHistory = false
	q.Audience = members
	q.Sources = nil
	p, e := d.PlanChat(q)
	must(t, e)
	p.Request.Confirmed = true

	d.respond <- fixtureTool{"codesk_lookup", `{"purpose":"selected","scope":"workspace","query":"南仓","kinds":["paragraph"]}`}
	ans, e := d.Chat(p.Request)
	must(t, e)
	t.Log("initial wire", <-d.wire)
	if !ans.Lookup {
		t.Fatal("expected lookup", ans)
	}
	q.LookupOf = q.Task
	q.Task = "run_retry_probe"
	p, e = d.PlanChat(q)
	must(t, e)
	t.Log("plan", p.Parts, p.Request.Sources)
	p.Request.Confirmed = true
	_, e = d.Chat(p.Request)
	must(t, e)
	raw := <-d.wire
	t.Log("audience wire", raw)
	if !strings.Contains(raw, "南仓试用两台。") {
		t.Fatal("missing allowed data")
	}
	if !strings.Contains(raw, "周五回访") || !strings.Contains(raw, "试用两台") || strings.Contains(raw, "单价") || strings.Contains(raw, "673") || strings.Contains(raw, "百分之八") || strings.Contains(raw, "HIDDEN_") {
		t.Fatal("restricted source reached audience")
	}
}
