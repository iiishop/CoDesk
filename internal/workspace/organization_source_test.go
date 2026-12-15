package workspace

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
)

func TestPrivateOrganizationSource(t *testing.T) {
	t.Parallel()
	d, west, east, person, grant := rosterTestDesk(t)
	grant(west, east, person.Ref)
	for i, body := range []string{
		`{"roster":true,"organizationSource":1}`,
		`{"canvas":{"target":"new","title":"组织图","changes":[{"action":"heading","label":"组织图"},{"action":"group","label":"西园"},{"action":"node","label":"小林","parent":"西园"}]},"organizationSource":1}`,
	} {
		p := d.lookupTerm(t, fmt.Sprint("one", i), "给西园画人员图", `{"scope":"workspace","query":"西园"}`)
		if len(p.Parts) < 1 || !strings.Contains(p.Parts[0], "[来源1]") {
			t.Errorf("unmarked organization: %v", p.Parts)
		}
		if a := d.model(body, p); !a.Canvas || a.Batch != nil || a.Lookup {
			t.Errorf("missing proposal: %+v", a)
		}
	}
	for i, body := range []string{
		`{"roster":true}`, `{"roster":true,"organizationSource":2}`,
		`{"roster":true,"organizationSource":-1}`, `{"roster":true,"organizationSource":9999}`,
		`{"assignment":true,"organizationSource":1}`, `{"temporary":"draft","organizationSource":1}`,
		`{"lookup":{"purpose":"private","scope":"workspace","query":"西园"},"organizationSource":1}`,
		`{"roster":true,"organizationSource":1,"assignment":true}`,
	} {
		p := d.lookupTerm(t, fmt.Sprint("bad", i), "画西园人员图", `{"scope":"workspace","query":"西园"}`)
		a := d.model(body, p)
		if a.Canvas || a.Batch != nil || a.Assignment || a.Lookup || a.Temporary != "" {
			t.Errorf("invalid reference accepted: %s %+v", body, a)
		}
	}
}

func TestPrivateRosterToolScope(t *testing.T) {
	// Availability depends on the disclosed page, not wording or the number of matches.
	for _, tc := range []struct {
		name                        string
		role, audience, retry, want bool
	}{
		{name: "names"},
		{name: "roles", role: true, want: true},
		{name: "audience", role: true, audience: true},
		{name: "review", role: true, retry: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := ChatRequest{LookupOf: "previous", Sources: []access.Ref{{Kind: "field", Part: "name"}}}
			if tc.role {
				q.Sources = append(q.Sources, access.Ref{Kind: "field", Part: "affiliation/1"})
			}
			if tc.audience {
				q.Audience = []string{"other"}
			}
			if tc.retry {
				q.LookupOf = ""
				q.ReviewOf = "frozen"
			}
			p, _ := withLookupPolicy(pi.Prompt{}, modelLookup{Scope: "workspace"}, q, chatPreview{page: &lookupPage{Organizations: 2, Roster: rosterScope{Checked: true, Positions: 1}}})
			wire, err := json.Marshal(p)
			must(t, err)
			if strings.Contains(string(wire), `"rosterEvidence":true`) != tc.want {
				t.Errorf("role schema advertised incorrectly for %s", tc.name)
			}
		})
	}
}

func TestPrivateOrganizationSourceRequiresDrawing(t *testing.T) {
	t.Parallel()
	d := identityTestDesk(t, false)
	for i, value := range []string{"0", "null", "1"} {
		p := d.plan(fmt.Sprint("notDraw", i), "核对分派")
		a := d.model(`{"assignment":true,"organizationSource":`+value+`}`, p)
		if a.Assignment || a.Lookup || a.Canvas || a.Batch != nil {
			t.Errorf("reference outside drawing: %s %+v", value, a)
		}
	}
}

func TestPrivateRosterToolScopePerson(t *testing.T) {
	q := ChatRequest{LookupOf: "initial", Sources: []access.Ref{
		{Kind: "field", ID: "person", Part: "name"}, {Kind: "field", ID: "person", Part: "affiliation/1"}, {Kind: "field", ID: "org", Part: "name"},
	}}
	page := &lookupPage{Roster: rosterScope{Checked: true, Positions: 4}}
	p, typed := withLookupPolicy(pi.Prompt{}, modelLookup{Scope: "workspace"}, q, chatPreview{page: page})
	wire, err := json.Marshal(p)
	must(t, err)
	if !typed || p.RosterEvidence || !strings.Contains(string(wire), `"roleEvidence":true`) || strings.Contains(p.System, "roster=true") {
		t.Error("a person's employment supports refresh only", p.RosterEvidence)
	}
}

func TestPrivateOrganizationSourceRoleUpdate(t *testing.T) {
	role := drawingRole{Employment: access.Ref{Kind: "field", ID: "p", Part: "affiliation/1", Revision: 2}, Organization: access.Ref{Kind: "field", ID: "org", Part: "name", Revision: 1}, Title: "主管"}
	old := role
	old.Employment.Revision--
	old.Title = "园艺"
	b := []drawingBinding{{Role: &role, Replaces: &old}}
	d := storedDrawing{Checked: true, Organization: role.Organization, Bindings: b, Drawing: Drawing{Changes: []DrawingChange{{Action: "role"}}}}
	p := answerPage{refs: []access.Ref{{Kind: "field", ID: "other", Part: "affiliation/1"}, role.person(), role.Employment, role.Organization}, parts: []string{"现任 · 秘书", "林甲", "现任 · 主管", "农场"}}
	const want = "林甲在农场现任主管[来源3]。"
	if got := p.roleUpdate(d); got != want {
		t.Error(got)
	}
	d.Bindings = nil
	d.Targets = map[string]drawingTarget{"board": {Bindings: b}}
	if got := p.roleUpdate(d); got != want {
		t.Error(got)
	}
	p.refs[2] = old.Employment
	if got := p.roleUpdate(d); got != "" {
		t.Errorf("retired employment quoted: %s", got)
	}
}

func TestPrivateOrganizationSourceClarify(t *testing.T) {
	t.Parallel()
	d, west, east, person, grant := rosterTestDesk(t)
	grant(west, east, person.Ref)
	for i, body := range []string{`{"clarify":true}`, `{"clarify":true,"organizationSource":1}`, `{"clarify":true,"roster":true,"organizationSource":1}`,
		`{"clarify":true,"organizationSource":1,"canvas":{"target":"new","changes":[{"action":"group","label":"东园"}]}}`} {
		p := d.lookupTerm(t, fmt.Sprint("clarify", i), "先核对目标", `{"scope":"workspace","query":"别称"}`)
		ans := d.model(body, p)
		if ans.Batch != nil || ans.Canvas || ans.Assignment || ans.Lookup {
			t.Fatal(ans)
		}
		if i == 0 {
			for _, part := range []string{"西园[来源", "东园[来源", "全名"} {
				if !strings.Contains(ans.Text, part) {
					t.Errorf("missing clarification %q in %q", part, ans.Text)
				}
			}
			if strings.Contains(ans.Text, "小林") {
				t.Error("unrequested role", ans.Text)
			}
		} else if ans.ReviewNote == "" {
			t.Error("mixed action accepted", body)
		} else if i >= 2 && (ans.Text != chooseRoster || ans.RetryReview) {
			t.Errorf("conflicting proposal must clarify: %+v", ans)
		}
	}
}
