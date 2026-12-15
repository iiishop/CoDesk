package workspace

import (
	"strings"
	"testing"
)

func TestDraftVisibleCoverage(t *testing.T) {
	facts := []string{"周三复测", "两台传感器"}
	for _, text := range []string{"两台传感器[周三复测]", "周三；两台传感器", "两台传感器\n[来源1]: 周三复测", "两台传感器 [引用](周三复测)"} {
		if len(missingFacts(text, facts)) != 1 {
			t.Fatal(text)
		}
	}
	if len(missingFacts("试用两台传感器，周三复测。", facts)) != 0 {
		t.Fatal("complete")
	}
}

func TestDraftCitedIntent(t *testing.T) {
	in := scopeInput{Purpose: "selected", Fragments: []scopeFragment{{ID: "1", Kind: "input", Text: "调出云亭试用记录"}, {ID: "2", Kind: "input", Text: "周三复测"}, {ID: "3", Kind: "source", Text: "试用了两台传感器"}}}
	goal := factQuote{"1", "云亭"}
	follow := factQuote{"2", "周三复测"}
	data := factQuote{"3", "两台传感器"}
	a := scopeAnswer{Facts: []factQuote{goal, follow}, Audience: "selected", Allow: []string{"3"}, Deny: []string{}}
	check := func(query string, facts []factQuote, valid bool) {
		t.Helper()
		plan, err := in.bindDraft(make([]flowFragmentKey, 3), a, []byte(query), facts)
		if (err == nil) != valid {
			t.Fatalf("query=%s facts=%v err=%v", query, facts, err)
		}
		if valid && (!strings.Contains(strings.Join(plan.quotes, " "), "周三复测") || plan.lookup == nil || plan.lookup.Query != "云亭" || plan.lookup.Purpose != "selected") {
			t.Fatal(plan)
		}
	}
	query := `{"id":"1","quote":"云亭"}`
	check(query, []factQuote{follow, data}, true)
	check("", []factQuote{follow}, false)
	check(query, nil, false)
	check(`{"id":"3","quote":"两台传感器"}`, []factQuote{follow, data}, false)
	check(query, []factQuote{{"2", "周四复测"}}, false)
	check(query, []factQuote{{"3", "三台传感器"}}, false)
	in.ManualOnly = true
	check(query, []factQuote{follow}, false)
	in.ManualOnly = false
	in.AfterLookup = true
	check(query, []factQuote{follow}, false)
}
