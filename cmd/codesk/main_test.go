package main

import (
	"encoding/json"
	"github.com/iiishop/CoDesk/internal/localipc"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/update"
	"github.com/iiishop/CoDesk/internal/workspace"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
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

func TestCLIProcess(t *testing.T) {
	originalEnv := os.Environ()
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	t.Setenv("LOCALAPPDATA", root)
	t.Setenv("HOME", root)
	config, e := localipc.Root()
	if e != nil {
		t.Fatal(e)
	}
	if !strings.HasPrefix(config, root) {
		t.Fatal("not isolated")
	}
	lock, e := update.Guard(config, true)
	if e != nil {
		t.Fatal(e)
	}
	db, e := store.Open(t.Context(), filepath.Join(config, store.Filename))
	if e != nil {
		t.Fatal(e)
	}
	s := workspace.New(t.Context(), db)
	stop, e := localipc.Start(config, s, db)
	if e != nil {
		t.Fatal(e)
	}
	binary := filepath.Join(root, "codesk.exe")
	build := exec.Command("go", "build", "-o", binary, ".")
	build.Env = originalEnv
	if out, e := build.CombinedOutput(); e != nil {
		t.Fatal(e, string(out))
	}
	invoke := func(code int, body string, args ...string) map[string]any {
		cmd := exec.Command(binary, append([]string{"--workspace", "local", "--output", "json"}, args...)...)
		cmd.Stdin = strings.NewReader(body)
		b, e := cmd.Output()
		var r map[string]any
		if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != code || json.Unmarshal(b, &r) != nil || r["ok"] != (code == 0) || r["v"] != float64(1) {
			t.Fatalf("%v: %v %s", args, e, b)
		}
		return r
	}
	invoke(0, "", "folder", "list")
	for _, args := range [][]string{{"search", "abc"}, {"recall", "abc"}, {"entity", "get", "x"}, {"source", "read", "--chunk", "x"}, {"record", "history", "x"}, {"proposal", "show", "x"}, {"type", "suggest", "x"}} {
		invoke(3, "", args...)
	}
	const draft = `{"task":"task","operationId":"save","rev":0,"body":"one"}`
	const stale = `{"task":"task","operationId":"stale","rev":0,"body":"two"}`
	invoke(0, draft, "draft", "save")
	invoke(0, draft, "draft", "save")
	conflict := invoke(4, stale, "draft", "save")
	if conflict["error"].(map[string]any)["code"] != "CONFLICT" {
		t.Fatal(conflict)
	}
	var body string
	var rev int
	if err := db.QueryRow("SELECT body,rev FROM local_draft WHERE task='task'").Scan(&body, &rev); err != nil || body != "one" || rev != 1 {
		t.Fatal(err, body, rev)
	}
	for _, a := range []string{"approve", "apply", "revert", "rollback"} {
		invoke(3, "{}", "proposal", a)
	}
	invoke(3, "", "mcp", "serve")
	begin := `{"task":"t","operationId":"cli-1"}`
	r := invoke(0, begin, "proposal", "begin")
	if e = stop(); e != nil {
		t.Fatal(e)
	}
	if e = db.Close(); e != nil {
		t.Fatal(e)
	}
	if e = lock.Close(); e != nil {
		t.Fatal(e)
	}
	invoke(4, stale, "draft", "save")
	r2 := invoke(0, begin, "proposal", "begin")
	if !reflect.DeepEqual(r["data"], r2["data"]) {
		t.Fatal("different receipt")
	}
}
