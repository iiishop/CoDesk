package workspace

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestDisclosureContract(t *testing.T) {
	for _, name := range []string{"AccessCatalog", "SuggestScope", "PreviewAccess", "ConfirmAccess", "GenerateReport", "ViewReport", "ExportReport"} {
		if _, ok := reflect.TypeOf((*Agent)(nil)).MethodByName(name); !ok {
			t.Errorf("missing desktop action %s", name)
		}
	}
}

func TestAccessDirectory(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	_, e = s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES ('p',1,'person','甲'),('q',1,'person','甲'),('o',1,'organization','公司'); INSERT INTO entity_affiliation VALUES ('p','o',NULL,'CTO',1,'','','')")
	must(t, e)
	c, e := a.AccessCatalog()
	must(t, e)
	if c.Draft.Version == "" || len(c.Identities) != 4 {
		t.Fatal(c)
	}
	labels := map[string]bool{}
	for _, i := range c.Identities {
		if labels[i.Label] {
			t.Fatal(i)
		}
		labels[i.Label] = true
		if i.Selector.Kind == "role" {
			raw, _ := json.Marshal(i)
			if !strings.Contains(string(raw), `"memberIds":["p"]`) {
				t.Fatal(string(raw))
			}
		}
	}
	_, e = s.db.Exec("UPDATE entity_affiliation SET is_current=0")
	must(t, e)
	d, e := a.AccessCatalog()
	must(t, e)
	if d.Draft.Version == c.Draft.Version {
		t.Fatal("stale directory")
	}
}
