package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCommands(t *testing.T) {
	for _, args := range [][]string{{}, {"--workspace", "other", "--output", "json", "search", "a"}, {"--workspace", "local", "--output", "json", "proposal", "stage"}} {
		r := execute(args, strings.NewReader("bad"))
		raw, e := json.Marshal(r)
		if e != nil || r.OK || r.Exit() != 2 && r.Exit() != 3 || !strings.Contains(string(raw), `"data":null`) {
			t.Fatal(r, e)
		}
	}
}
