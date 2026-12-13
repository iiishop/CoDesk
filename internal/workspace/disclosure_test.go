package workspace

import (
	"encoding/json"
	"github.com/iiishop/CoDesk/internal/access"
	"reflect"
	"strings"
	"testing"
)

func TestDisclosureContract(t *testing.T) {
	for _, name := range []string{"AccessCatalog", "SuggestScope", "SuggestScopeFrom", "PreviewAccess", "ConfirmAccess", "GenerateReport", "ViewReport", "ExportReport"} {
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

func TestResourceCatalog(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	_, e = s.db.Exec(`INSERT INTO entity(id,revision,kind,name,bio) VALUES ('p',1,'person','甲','bio1'),('q',1,'person','乙','');
 INSERT INTO entity_attribute VALUES('p','dept','R&D','private');
 INSERT INTO exchange(id,revision,title,body,occurred_at,context,deleted) VALUES('x',1,'meeting','text','','',0);
 INSERT INTO conversation_message VALUES('m','sess',0,'original','');
 INSERT INTO work_item(id,revision,title,goal,acceptance,status,priority,created_at,updated_at) VALUES('w',1,'work','goal','ok','todo','low','','');
 INSERT INTO commitment(id,revision,promisor_id,promisee_id,exchange_id,body,due_at,status,evidence_id,completion_evidence_id,deleted) VALUES('k',1,'p','q','x','promise','','agreed',NULL,NULL,0);
 INSERT INTO claim(id,revision,subject_id,predicate,value,layer,status,valid_from,valid_to,recorded_at) VALUES('f',1,'p','job','fact','fact','confirmed','','','');
 INSERT INTO canvas VALUES('b','board',1,0);
 INSERT INTO canvas_element VALUES('b','el','{"kind":"note","label":"canvas"}');
 INSERT INTO knowledge_type VALUES('t','type','test','active',1);
 INSERT INTO type_version VALUES('t',1,'hash');
 INSERT INTO knowledge_record VALUES('r','t',1,'record','body','{}',1,'active');`)
	must(t, e)
	c, e := a.AccessCatalog()
	must(t, e)
	seen := map[string]bool{}
	for _, item := range c.Items {
		seen[item.Ref.Kind] = true
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: item.Ref, AI: "deny"})
	}
	for _, k := range []string{"entity", "field", "exchange", "conversation_message", "work_item", "commitment", "claim", "canvas", "canvas_element", "knowledge_record"} {
		if !seen[k] {
			t.Error("missing", k)
		}
	}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	o, _, _, e := a.disclosureOwner()
	must(t, e)
	for _, i := range c.Items {
		text, err := o.Read(t.Context(), []access.Ref{i.Ref})
		if i.Selectable != (err == nil) || strings.Contains(strings.Join(text, ""), "private") {
			t.Fatal(i, text, err)
		}
	}
}

func TestUnregisteredProcessingDenied(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	_, chat := a.Chat(ChatRequest{Confirmed: true, Scope: "workspace", Task: "demo", Question: "Q"})
	_, embed := a.Embed(EmbedRequest{Confirmed: true, Query: "Q", Budget: 100, Version: "v1", Model: "m"})
	_, image := a.DescribeImage(ImageConsent{Confirmed: true, Hash: strings.Repeat("a", 64), Ref: Ref{"document", "doc", 1}})
	_, gen := a.Generate(1, "extract")
	for path, e := range map[string]error{"chat": chat, "embed": embed, "image": image, "generate": gen} {
		if e != access.ErrRestricted {
			t.Errorf("%s leaked result or reason: %v", path, e)
		}
	}
}

func TestOwnerExportCurrentRevisionOnly(t *testing.T) {
	s := testWorkspace(t)
	d, e := s.SaveDocument(DocumentDraft{Title: "title", Markdown: "old"})
	must(t, e)
	_, e = s.SaveDocument(DocumentDraft{Ref: d.Ref, Title: "title", Markdown: "new"})
	must(t, e)
	if f, e := s.ExportMarkdown(d.Ref.ID, 1); e == nil || f.Markdown != "" {
		t.Fatal("superseded export")
	}
	f, e := s.ExportMarkdown(d.Ref.ID, 2)
	must(t, e)
	if f.Markdown != "new" {
		t.Fatal("current export")
	}
}

func TestInheritedPreviewAndAmbiguity(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	_, e = s.db.Exec(`INSERT INTO entity(id,revision,kind,name) VALUES('a',1,'person','甲'),('b',1,'person','乙'),('f',1,'organization','一厂'),('g',1,'organization','二厂');
 INSERT INTO entity_affiliation VALUES ('a','f',NULL,'CTO',1,'','',''),('b','g',NULL,'CTO',1,'','','')`)
	must(t, e)
	doc, e := s.SaveDocument(DocumentDraft{Title: "纪要", Markdown: "first\n\nsecond"})
	must(t, e)
	c, e := a.AccessCatalog()
	must(t, e)
	x, e := a.SuggestScope("仅 CTO")
	must(t, e)
	if len(x.Scope.Include) != 0 || len(x.Unresolved) == 0 {
		t.Error("ambiguous role", x)
	}
	people := []string{"a"}
	c.Draft.Bindings = []AccessBinding{{Ref: access.Ref{Kind: "document", ID: doc.Ref.ID, Revision: 1}, AI: "deny", Override: &people}}
	p, e := a.PreviewAccess(c.Draft)
	must(t, e)
	if len(p.Changes) != 3 {
		t.Error("inherited grants missing", p)
	}
	for _, change := range p.Changes {
		if !reflect.DeepEqual(change.After, people) {
			t.Error(change)
		}
	}
	_, e = s.SaveDocument(DocumentDraft{Ref: doc.Ref, Title: "纪要", Markdown: "second\n\nfirst"})
	must(t, e)
	if a.ConfirmAccess(p.Token) == nil {
		t.Fatal("preview survived reorder")
	}
}

func TestRetireDeletedProfilePolicy(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	x, e := s.SaveEntity(EntityDraft{Kind: "person", Name: "小甲"})
	must(t, e)
	c, e := a.AccessCatalog()
	must(t, e)
	for _, item := range c.Items {
		c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: item.Ref, AI: "deny"})
	}
	v, e := a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
	must(t, s.DeleteObject(x.Ref))
	c, e = a.AccessCatalog()
	must(t, e)
	c.Draft.Bindings = nil
	v, e = a.PreviewAccess(c.Draft)
	must(t, e)
	must(t, a.ConfirmAccess(v.Token))
}
