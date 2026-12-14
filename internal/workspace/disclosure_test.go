package workspace

import (
	"encoding/json"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/pi"
	"reflect"
	"strings"
	"testing"
)

func TestDisclosureContract(t *testing.T) {
	for _, name := range []string{"AccessCatalog", "SuggestScope", "SuggestScopeFrom", "PreviewAccess", "ConfirmAccess", "GenerateReport", "GenerateBriefReport", "ViewReport", "ExportReport"} {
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

	// A name can copy another person's rendered label, repeatedly.
	add := func(name string) string {
		v, err := s.SaveEntity(EntityDraft{Kind: "person", Name: name})
		must(t, err)
		return v.Ref.ID
	}
	add("公司 · CTO")
	_, e = s.db.Exec("UPDATE entity_affiliation SET is_current=1; INSERT INTO entity_affiliation VALUES ('q','o',NULL,'CTO',1,'','','')")
	must(t, e)
	first, second := add("小林"), add("小林")
	check := func(ids ...string) map[string]string {
		t.Helper()
		catalog, err := a.AccessCatalog()
		must(t, err)
		seen, names := map[string]string{}, map[string]string{}
		for _, i := range catalog.Identities {
			key := strings.Join(strings.Fields(i.Label), " ")
			if other, ok := seen[key]; ok {
				t.Errorf("label %q maps to both %s and %s", key, other, i.Selector.ID)
			}
			seen[key] = i.Selector.ID
			if i.Selector.Kind == "role" && len(i.MemberIDs) != 0 {
				t.Errorf("ambiguous role exposed members: %+v", i)
			}
			if i.Selector.Kind == "person" {
				names[i.Selector.ID] = i.Label
				if !reflect.DeepEqual(i.MemberIDs, []string{i.Selector.ID}) {
					t.Errorf("changed membership: %+v", i)
				}
			}
		}
		for _, id := range ids {
			if !strings.Contains(names[id], id) {
				t.Errorf("missing identity %s in %q", id, names[id])
			}
		}
		return names
	}
	copied := check(first, second)[first]
	third := add(copied)
	chained := check(first, second, third)[third]
	fourth := add(chained)
	left, right := add("林 明"), add("林   明")
	check(first, second, third, fourth, left, right)
	for _, name := range []string{"CTO", "小林", copied, chained, "林 明"} {
		suggestion, err := a.SuggestScope("仅 " + name)
		must(t, err)
		if len(suggestion.Scope.Include) != 0 || len(suggestion.Unresolved) == 0 {
			t.Errorf("ambiguous name %q resolved: %+v", name, suggestion)
		}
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

func TestRevokeAfterModelSwitch(t *testing.T) {
	s := testWorkspace(t)
	a, err := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, err)
	configure := func(id string) {
		_, err := a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1:8080/v1", Model: id, APIKey: "synthetic"})
		must(t, err)
	}
	configure("old")
	for _, title := range []string{"first", "second"} {
		_, err := s.SaveDocument(DocumentDraft{Title: title, Markdown: "text"})
		must(t, err)
	}
	c, err := a.AccessCatalog()
	must(t, err)
	for _, i := range c.Items {
		if i.Ref.Kind == "document" {
			c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: i.Ref, AI: "models", Models: []string{c.Channel}})
		}
	}
	if len(c.Draft.Bindings) != 2 {
		t.Fatal("fixture")
	}
	p, err := a.PreviewAccess(c.Draft)
	must(t, err)
	must(t, a.ConfirmAccess(p.Token))
	configure("new")
	d, err := a.AccessCatalog()
	must(t, err)
	if d.Channel == c.Channel {
		t.Fatal("channel unchanged")
	}
	d.Draft.Bindings[0].AI = "deny"
	d.Draft.Bindings[0].Models = nil
	p, err = a.PreviewAccess(d.Draft)
	must(t, err)
	must(t, a.ConfirmAccess(p.Token))
	after, err := a.AccessCatalog()
	must(t, err)
	if !reflect.DeepEqual(after.Draft.Bindings, d.Draft.Bindings) {
		t.Fatal("dormant channel changed")
	}
	o, ch, _, err := a.disclosureOwner()
	must(t, err)
	for _, b := range after.Draft.Bindings {
		for _, model := range []string{ch.ID, c.Channel} {
			if o.Check(t.Context(), access.Request{Action: access.Private, Channel: model}, b.Ref).Allowed {
				t.Fatal("old or new model incorrectly granted")
			}
		}
	}
	for _, model := range []string{c.Channel, "unknown"} {
		after.Draft.Bindings[0].AI = "models"
		after.Draft.Bindings[0].Models = []string{model}
		if _, err = a.PreviewAccess(after.Draft); err == nil {
			t.Fatal("unknown model added")
		}
	}
	after.Draft.Bindings[0].AI = "deny"
	after.Draft.Bindings[0].Models = nil
	after.Draft.Bindings[1].AI = "deny"
	after.Draft.Bindings[1].Models = nil
	p, err = a.PreviewAccess(after.Draft)
	must(t, err)
	must(t, a.ConfirmAccess(p.Token))
}

func TestScopeDraftExclusions(t *testing.T) {
	s := testWorkspace(t)
	a, err := NewAgent(s, t.TempDir(), nil)
	must(t, err)
	_, err = s.db.Exec("INSERT INTO entity(id,revision,kind,name) VALUES ('p',1,'person','小甲'),('q',1,'person','小乙')")
	must(t, err)
	_, err = s.SaveDocument(DocumentDraft{Title: "周报", Markdown: "first\n\nsecond"})
	must(t, err)
	for _, phrase := range []string{"允许小甲，不要给小乙", "允许小甲，禁止小乙", "允许小甲，允许名单不含小甲、小乙", "允许小甲，别让小乙知道", "允许小甲，不要给小乙和小甲以外的人", "允许小甲，允许小乙，禁止小乙", "允许小甲，包含周报，排除周报 · 段落 2"} {
		v, err := a.SuggestScope(phrase)
		must(t, err)
		if len(v.Scope.Include) != 1 || v.Scope.Include[0].ID != "p" {
			t.Errorf("wrong allow list for %q", phrase)
		}
		if len(v.Unresolved) == 0 && (len(v.Scope.Exclude) != 1 || v.Scope.Exclude[0].ID != "q") {
			t.Errorf("missing exclusion or review for %q", phrase)
		}
		for _, person := range v.Scope.Include {
			if person.ID == "q" {
				t.Errorf("negative person recommended as included")
			}
		}
		for _, r := range v.Refs {
			if r.Kind == "document" && len(v.Unresolved) == 0 && strings.Contains(phrase, "排除") {
				t.Error("whole document recommended without resolving paragraph exception")
			}
		}
	}
}

func TestScopeDraftPositiveSelection(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	_, e = s.db.Exec(`INSERT INTO entity(id,revision,kind,name) VALUES ('a',1,'person','甲'),('b',1,'person','乙'),('o',1,'organization','公司');
 INSERT INTO entity_affiliation VALUES('a','o',NULL,'CTO',1,'','','')`)
	must(t, e)
	doc, e := s.SaveDocument(DocumentDraft{Title: "发布安排", Markdown: "text"})
	must(t, e)
	v, e := a.SuggestScope("把发布安排开放给现任 CTO")
	must(t, e)
	if len(v.Refs) != 1 || v.Refs[0].ID != doc.Ref.ID || len(v.Scope.Include) != 1 || v.Scope.Include[0].Kind != "role" || len(v.Unresolved) != 0 {
		t.Fatal(v)
	}
	v, e = a.SuggestScope("允许甲、乙")
	must(t, e)
	if len(v.Scope.Include) != 2 {
		t.Fatal(v)
	}
	_, e = s.SaveEntity(EntityDraft{Kind: "person", Name: "现任 CTO、乙"})
	must(t, e)
	v, e = a.SuggestScope("允许现任 CTO、乙")
	must(t, e)
	if len(v.Scope.Include) != 0 || len(v.Unresolved) != 1 {
		t.Fatal("role list conflicts with a literal name", v)
	}
	v, e = a.SuggestScope("不要把发布安排开放给乙")
	must(t, e)
	if len(v.Scope.Include) > 0 || len(v.Unresolved) == 0 {
		t.Fatal(v)
	}
}

func TestScopeDraftListBoundaries(t *testing.T) {
	s := testWorkspace(t)
	a, err := NewAgent(s, t.TempDir(), nil)
	must(t, err)
	people := map[string]access.Selector{}
	for _, name := range []string{"李明", "王芳", "李明、王芳", "甲", "甲、乙", "乙、丙", "丙", "丁", "戊", "己、庚"} {
		p, err := s.SaveEntity(EntityDraft{Kind: "person", Name: name})
		must(t, err)
		people[name] = access.Selector{Kind: "person", ID: p.Ref.ID}
	}
	for _, model := range []bool{false, true} {
		for _, directive := range []string{"仅", "排除"} {
			for _, name := range []string{"李明、王芳", "丁、李明、王芳、戊", "李明 、 王芳", "甲、乙、丙", "丁、未知"} {
				text := directive + name
				if model {
					raw, err := json.Marshal(map[string][]string{map[string]string{"仅": "include", "排除": "exclude"}[directive]: {name}})
					must(t, err)
					text = string(raw)
				}
				v, err := a.scopeDraft(text, model)
				must(t, err)
				if len(v.Scope.Include) != 0 || len(v.Scope.Exclude) != 0 || len(v.Unresolved) != 1 {
					t.Errorf("model=%t ambiguous list %q must require clarification: %+v", model, text, v)
				}
				if model && (v.Scope.Name != "" || v.Scope.Description != "" || strings.Contains(strings.Join(v.Unresolved, ""), name)) {
					t.Errorf("model text leaked: %+v", v)
				}
			}
		}
		text := "允许丁、戊，排除甲、乙、丙"
		if model {
			text = `{"include":["丁","戊"],"exclude":["甲、乙、丙"]}`
		}
		v, err := a.scopeDraft(text, model)
		must(t, err)
		if !reflect.DeepEqual(v.Scope.Include, []access.Selector{people["丁"], people["戊"]}) || len(v.Scope.Exclude) != 0 || len(v.Unresolved) != 1 {
			t.Errorf("independent directive changed: %+v", v)
		}
		text = "允许甲、乙、丁，排除己、庚、戊"
		if model {
			text = `{"include":["甲、乙","丁"],"exclude":["己、庚","戊"]}`
		}
		v, err = a.scopeDraft(text, model)
		must(t, err)
		if !reflect.DeepEqual(v.Scope.Include, []access.Selector{people["甲、乙"], people["丁"]}) ||
			!reflect.DeepEqual(v.Scope.Exclude, []access.Selector{people["己、庚"], people["戊"]}) || len(v.Unresolved) != 0 {
			t.Errorf("unique grouping lost: %+v", v)
		}
	}
}

func TestScopeDraftCompoundIdentity(t *testing.T) {
	s := testWorkspace(t)
	a, err := NewAgent(s, t.TempDir(), nil)
	must(t, err)
	add := func(name string) access.Selector {
		p, err := s.SaveEntity(EntityDraft{Kind: "person", Name: name})
		must(t, err)
		return access.Selector{Kind: "person", ID: p.Ref.ID}
	}
	pair := []access.Selector{add("李明"), add("王芳")}
	other := add("陈晨")
	const name = "李明、王芳"
	for n := 0; n <= 2; n++ {
		if n > 0 {
			add(name)
		}
		for _, prefix := range []string{"允许", "排除"} {
			v, err := a.SuggestScope(prefix + name)
			must(t, err)
			selected := v.Scope.Include
			if prefix == "排除" {
				selected = v.Scope.Exclude
			}
			if n == 0 {
				if !reflect.DeepEqual(selected, pair) || len(v.Unresolved) != 0 {
					t.Errorf("lost unique list: %+v", v)
				}
			} else if len(v.Scope.Include)+len(v.Scope.Exclude)+len(v.Refs) != 0 || len(v.Unresolved) != 1 {
				t.Errorf("%d whole names accepted: %+v", n, v)
			}
		}
	}
	for _, text := range []string{"允许陈晨，允许李明、王芳", "允许陈晨，排除李明、王芳", "允许陈晨，允许王芳、李明、王芳"} {
		v, err := a.SuggestScope(text)
		must(t, err)
		if !reflect.DeepEqual(v.Scope.Include, []access.Selector{other}) || len(v.Scope.Exclude)+len(v.Refs) != 0 || len(v.Unresolved) != 1 {
			t.Errorf("mixed directives: %+v", v)
		}
	}
}

func TestScopeDraftNameAlsoDocument(t *testing.T) {
	for _, whole := range []int{0, 1, 2} {
		s := testWorkspace(t)
		a, err := NewAgent(s, t.TempDir(), nil)
		must(t, err)
		const name = "李明、王芳"
		names := []string{"李明", "王芳", "陈晨"}
		for i := 0; i < whole; i++ {
			names = append(names, name)
		}
		for _, label := range names {
			_, err := s.SaveEntity(EntityDraft{Kind: "person", Name: label})
			must(t, err)
		}
		for docs := 0; docs <= 2; docs++ {
			var id string
			if docs > 0 {
				d, err := s.SaveDocument(DocumentDraft{Title: name, Markdown: "COMMON"})
				must(t, err)
				id = d.Ref.ID
			}
			if docs+whole == 0 {
				continue
			}
			for _, prefix := range []string{"允许", "排除"} {
				v, err := a.SuggestScope("允许陈晨，" + prefix + name)
				must(t, err)
				if len(v.Scope.Include) != 1 || len(v.Scope.Exclude)+len(v.Refs) != 0 || len(v.Unresolved) != 1 {
					t.Errorf("whole=%d docs=%d: %+v", whole, docs, v)
				}
			}
			v, err := a.SuggestScope("把" + name + "开放给陈晨")
			must(t, err)
			if docs == 1 {
				if len(v.Refs) != 1 || v.Refs[0].ID != id || len(v.Scope.Include) != 1 || len(v.Unresolved) != 0 {
					t.Errorf("explicit selection: %+v", v)
				}
			} else if len(v.Refs)+len(v.Scope.Include) != 0 || len(v.Unresolved) != 1 {
				t.Errorf("ambiguous title: %+v", v)
			}
			if whole > 0 && docs == 1 {
				v, err = a.SuggestScope("把" + name + "开放给" + name)
				must(t, err)
				if len(v.Scope.Include)+len(v.Refs) != 0 || len(v.Unresolved) != 1 {
					t.Errorf("partial directive: %+v", v)
				}
			}
		}
	}
}

func TestScopeDraftClauseBoundaries(t *testing.T) {
	s := testWorkspace(t)
	a, err := NewAgent(s, t.TempDir(), nil)
	must(t, err)
	for _, name := range []string{"乙开放给丙", "丙"} {
		_, err = s.SaveEntity(EntityDraft{Kind: "person", Name: name})
		must(t, err)
	}
	for _, title := range []string{"甲", "甲开放给乙", "允许丙"} {
		_, err = s.SaveDocument(DocumentDraft{Title: title, Markdown: "COMMON"})
		must(t, err)
	}
	for _, text := range []string{"把甲开放给乙开放给丙", "允许丙"} {
		v, err := a.SuggestScope(text)
		must(t, err)
		if len(v.Refs)+len(v.Scope.Include)+len(v.Scope.Exclude) != 0 || len(v.Unresolved) != 1 {
			t.Errorf("multiple interpretations of %q: %+v", text, v)
		}
	}
	v, err := a.SuggestScope("包含甲")
	must(t, err)
	if len(v.Refs) != 1 || len(v.Unresolved) != 0 || len(v.Scope.Include) != 0 {
		t.Fatal(v)
	}
}
