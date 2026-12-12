package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPolicy(t *testing.T) {
	for _, dir := range []string{"update", "store", "transfer", "modelconfig", "workspace", "noderuntime", "workitem", "multica", "connector", "events", "desktop"} {
		t.Run(dir, func(t *testing.T) {
			root := t.TempDir()
			name := filepath.Join(root, "internal", dir, "install.go")
			if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
				t.Fatal(err)
			}
			write := func(path, body string) {
				if err := os.WriteFile(path, []byte("package sample\nfunc f(){\n"+body+"\n}"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			bad := []string{
				"_ = os.Remove(path)",
				"(_) = os.Remove(path)",
				"if err := os.Remove(path); err != nil { /* best effort */ }",
				"if nil != tx.Rollback() {}",
				"if _, e := f.Write(data); nil != e {}",
				"if os.Remove(path) == nil { ok() } else {}",
				"os.RemoveAll(dir)",
				"defer tx.Rollback()",
				"go restoreBackup()",
				"defer func() error { return os.Remove(p) }()",
				"err := os.Remove(p); _ = err",
				"defer windows.LocalFree(handle)",
				"_, _ = f.Write(data)",
				"os.Rename(a,b)",
				"defer file.Close()",
				"_ = cleanup() // codesk:ignore-cleanup-error: because",
				"tx.Rollback() // codesk:ignore-cleanup-error:",
				"var _ = os.WriteFile(p,b,0644)",
				"_, _ = db.ExecContext(ctx,q)",
				"defer func(){ removeUpdateArtifact(p) }()",
			}
			write(name, strings.Join(bad, "\n"))
			var log bytes.Buffer
			if run(root, &log) != 1 {
				t.Fatal("silent failures accepted")
			}
			for n := range bad {
				if !strings.Contains(log.String(), fmt.Sprintf("%s:%d:", name, n+3)) {
					t.Errorf("missing violation %s: %s", bad[n], log.String())
				}
			}
			write(name, "if err := os.Remove(path); err != nil { return }; if p != nil {}; ch := make(chan int); m := map[int]int{}; k := 1; data := \"ok\"; close(ch); delete(m,k); _ = len(data); _, err := f.Write(data); if err != nil { return }; defer func(){ err = errors.Join(err, tx.Rollback()) }()")
			write(filepath.Join(filepath.Dir(name), "bad_test.go"), bad[0])
			log.Reset()
			if run(root, &log) != 0 {
				t.Fatal(log.String())
			}
		})
	}
}
