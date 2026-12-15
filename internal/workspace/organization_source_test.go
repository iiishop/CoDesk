package workspace

import (
	"fmt"
	"strings"
	"testing"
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
