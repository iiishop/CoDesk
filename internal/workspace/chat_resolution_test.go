package workspace

import (
	"database/sql"
	"encoding/json"
	"github.com/iiishop/CoDesk/internal/store"
	"strings"
	"testing"
)

func personTarget(t *testing.T, d *identityDesk) *ChatAudienceTarget {
	t.Helper()
	c, err := d.AccessCatalog()
	must(t, err)
	for _, item := range c.Identities {
		if item.Selector.Kind == "person" && item.Selector.ID == d.person {
			return &ChatAudienceTarget{item.Selector, item.Label}
		}
	}
	t.Fatal("unknown test person")
	return nil
}

func TestFlowRejectedPasteAndLostReceipt(t *testing.T) {
	a, e := NewAgent(testWorkspace(t), t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	if _, e = a.SubmitChatInput(h.SessionID, "a", 1, strings.Repeat("访", 1366)); e != errInvalidInput {
		t.Fatal(e)
	}
	f, e := a.ChatFlow(h.SessionID)
	must(t, e)
	if f.Seq != 0 {
		t.Fatal(f.Seq)
	}
	for range 2 {
		_, e = a.SubmitChatInput(h.SessionID, "a", 1, strings.Repeat("访", 1365))
		must(t, e)
		_, e = a.SubmitChatInput(h.SessionID, "b", 2, "周五回访")
		must(t, e)
	}
	f, e = a.ChatFlow(h.SessionID)
	must(t, e)
	if len(f.Inputs) != 2 || f.Epoch != 2 || f.Inputs[0].ID != "a" || f.Inputs[1].Text != "周五回访" {
		t.Fatal(f)
	}
}

func TestFlowRestrictedRecovery(t *testing.T) {
	for _, action := range []string{"exclude", "correct"} {
		t.Run(action, func(t *testing.T) {
			d := identityTestDesk(t, false)
			q := d.plan("run", "周五回访").Request
			const raw = "读 https://news.test/path?key=123，采购单价和节约比例留在我的私人备注里，别写进组里的版本"
			f, e := d.SubmitChatInput(d.session, "a", 1, raw)
			must(t, e)
			if f.Inputs[0].Resolution != "restricted" {
				t.Fatal(f)
			}
			f, e = d.SubmitChatInput(d.session, "b", 2, "不用链接了，周五回访")
			must(t, e)
			if _, e = d.DecideChatInput(d.session, f.Seq, f.Epoch, q.Channel, q.Version); e == nil || len(d.wire) > 0 {
				t.Fatal("unresolved link dispatched")
			}
			for _, bad := range []struct {
				id         string
				seq, epoch int64
				correction string
			}{
				{"a", 1, f.Epoch - 1, "改期"}, {"a", 2, f.Epoch, "改期"}, {"a", 1, f.Epoch, raw}, {"b", 2, f.Epoch, "改期"},
			} {
				if _, e = d.ResolveChatInput(d.session, bad.id, bad.seq, bad.epoch, "correct", bad.correction); e == nil {
					t.Fatal("invalid correction accepted")
				}
			}
			correction := ""
			if action == "correct" {
				correction = "改用青榆资料"
			}
			f, e = d.ResolveChatInput(d.session, "a", 1, f.Epoch, action, correction)
			must(t, e)
			if f.Epoch != 3 || !f.Paused || f.Inputs[0].Resolution != strings.TrimSuffix(action, "e")+"ed" {
				t.Fatal(f)
			}
			if _, e = d.ResolveChatInput(d.session, "a", 1, f.Epoch, "exclude", ""); e == nil {
				t.Fatal("overwrote resolution")
			}
			f, e = d.SubmitChatInput(d.session, "a", 1, raw)
			must(t, e)
			if f.Epoch != 3 || f.Seq != 2 || f.Inputs[0].Text != raw {
				t.Fatal(f)
			}
			d.reply <- `{\"changes\":[{\"id\":\"\",\"revision\":0,\"question\":\"周五回访\",\"state\":\"ready\",\"audience\":\"selected\",\"note\":\"单价仅本人\"}]}`
			f, e = d.DecideChatInput(d.session, f.Seq, f.Epoch, q.Channel, q.Version)
			must(t, e)
			verify := func(text string) {
				t.Helper()
				for _, secret := range []string{"news.test", "key=123", "restricted", "correction"} {
					if strings.Contains(text, secret) {
						t.Fatalf("unsafe payload %s", text)
					}
				}
				for _, keep := range []string{"周五回访", "采购单价和节约比例留在我的私人备注里，别写进组里的版本", correction} {
					if !strings.Contains(text, keep) {
						t.Fatalf("lost context %s", text)
					}
				}
			}
			verify(<-d.wire)
			q.FlowTask = f.Tasks[0].ID
			q.FlowRevision = 1
			q.Audience = []string{d.person}
			var path, name string
			var seq int
			must(t, d.s.db.QueryRow("PRAGMA database_list").Scan(&seq, &name, &path))
			must(t, d.s.db.Close())
			db, e := store.Open(t.Context(), path)
			must(t, e)
			defer db.Close()
			s := New(t.Context(), db)
			a, e := NewAgent(s, t.TempDir(), nil)
			must(t, e)
			frozen, e := a.ChatFlow(d.session)
			must(t, e)
			if frozen.Inputs[0] != f.Inputs[0] {
				t.Fatal("changed original")
			}
			must(t, s.transaction(func(tx *sql.Tx) error {
				in, keys, e := scopeInputs(tx, q, nil)
				if e != nil {
					return e
				}
				data, e := json.Marshal(in)
				if e != nil {
					return e
				}
				verify(string(data))
				if len(in.Utterances) != 2 || in.Utterances[0].Seq != 1 || in.Utterances[1].Seq != 2 || keys[len(keys)-1].Seq != 2 {
					t.Fatal(in)
				}
				return nil
			}))
			_, e = a.ClearChatHistory(d.session)
			must(t, e)
			var n int
			must(t, s.db.QueryRow("SELECT count(*) FROM chat_resolution").Scan(&n))
			if n != 0 {
				t.Fatal("orphaned resolution")
			}
		})
	}
}

func TestScopeClarificationIsNotAuthority(t *testing.T) {
	in := scopeInput{Fragments: []scopeFragment{{ID: "1"}}}
	a := scopeAnswer{Audience: "clarify", Allow: []string{}, Facts: []factQuote{}, Deny: []string{"1"}}
	ask := func(reason string) string { return in.clarification(a, reason, json.RawMessage("null"), []factQuote{}) }
	if !strings.Contains(ask("lookup"), "补查") || ask("private text") != "" {
		t.Fatal("bad clarification")
	}
	a.Allow = []string{"1"}
	if ask("lookup") != "" {
		t.Fatal("malformed permission treated as clarification")
	}
}

func TestFlowTargetSingleMemberTeam(t *testing.T) {
	s := testWorkspace(t)
	org, e := s.SaveEntity(EntityDraft{Kind: "organization", Name: "甲公司"})
	must(t, e)
	team, e := s.SaveEntity(EntityDraft{Kind: "team", Name: "装配组", OrganizationID: org.Ref.ID})
	must(t, e)
	person, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "林某", Affiliations: []Affiliation{{OrganizationID: org.Ref.ID, DepartmentID: team.Ref.ID, IsCurrent: true}}})
	must(t, e)
	d := identityDeskFor(t, s, person.Ref.ID, false)
	q := d.plan("run", "周五回访").Request
	q.Token = ""
	f, e := d.SubmitChatInput(d.session, "turn", 1, q.Question)
	must(t, e)
	d.reply <- `{\"changes\":[{\"id\":\"\",\"revision\":0,\"question\":\"周五回访\",\"state\":\"ready\",\"audience\":\"selected\",\"note\":\"\"}]}`
	f, e = d.DecideChatInput(d.session, f.Seq, f.Epoch, q.Channel, q.Version)
	must(t, e)
	<-d.wire
	q.FlowTask = f.Tasks[0].ID
	q.FlowRevision = 1
	q.FlowEpoch = f.Epoch
	q.Audience = []string{d.person}
	q.IncludeHistory = false
	c, e := d.AccessCatalog()
	must(t, e)
	if d.validChat(q) || c.matchesTarget(q) {
		t.Fatal("guessed target")
	}
	q.AudienceTarget = personTarget(t, d)
	if !c.matchesTarget(q) {
		t.Fatal("missing person")
	}
	digest, e := chatDigest(q)
	must(t, e)
	q.AudienceTarget.Label = "装配组"
	if c.matchesTarget(q) {
		t.Fatal("spoofed label")
	}
	q.AudienceTarget.Selector.Kind = "team"
	q.AudienceTarget.Selector.ID = team.Ref.ID
	if !c.matchesTarget(q) {
		t.Fatal("missing team")
	}
	owner, _, _, e := d.disclosureOwner()
	must(t, e)
	must(t, s.transaction(func(tx *sql.Tx) error { return d.checkTurn(tx, q, owner) }))
	next, e := chatDigest(q)
	must(t, e)
	if next == digest {
		t.Fatal("recipient switch reused token")
	}
}
