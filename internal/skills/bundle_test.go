package skills

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
	"testing/fstest"
)

func TestBundle(t *testing.T) {
	b, e := os.ReadFile("manifest.json")
	if e != nil {
		t.Fatal(e)
	}
	var m struct {
		CLI    int
		Skills []struct{ Name, Version, Description, Permission, SHA256 string }
	}
	if json.Unmarshal(b, &m) != nil || m.CLI != 1 || len(m.Skills) != 3 {
		t.Fatal("manifest")
	}
	pub, e := os.ReadFile("key.hex")
	if e != nil {
		t.Fatal(e)
	}
	key, e := hex.DecodeString(string(pub))
	if e != nil {
		t.Fatal(e)
	}
	sig, e := os.ReadFile("manifest.sig")
	if e != nil {
		t.Fatal(e)
	}
	b = bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
	if !ed25519.Verify(key, b, sig) {
		t.Fatal("manifest signature")
	}
	wrongKey := bytes.Clone(key)
	wrongKey[0] ^= 1
	if ed25519.Verify(wrongKey, b, sig) {
		t.Fatal("signature accepted with a different public key")
	}
	for _, s := range m.Skills {
		if s.Permission != "read,stage" || s.Version != "1.0.0" || s.Description == "" {
			t.Fatal(s)
		}
	}
}
func TestTamper(t *testing.T) {
	if err := Verify(); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"manifest.json", "manifest.sig", "cross-doc-synthesis.skill", "ingest-archive.skill", "open-schema-modeling.skill"} {
		f := fstest.MapFS{}
		for _, name := range []string{"manifest.json", "manifest.sig", "cross-doc-synthesis.skill", "ingest-archive.skill", "open-schema-modeling.skill"} {
			b, err := files.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			if name == k {
				b[0] ^= 1
			}
			f[name] = &fstest.MapFile{Data: b}
		}
		if _, err := verify(f); err == nil {
			t.Fatal(k)
		}
	}
	if _, err := Body("../import"); err == nil {
		t.Fatal("path accepted")
	}
}
func TestAllTasks(t *testing.T) {
	for _, task := range []string{"archive_plan", "meeting_brief", "model_schema"} {
		if _, err := ForTask(task); err != nil {
			t.Errorf("no trigger %s", task)
		}
	}
}
func TestScope(t *testing.T) {
	for task, name := range map[string]string{"archive_plan": "ingest-archive", "compare_sources": "cross-doc-synthesis", "model_schema": "open-schema-modeling"} {
		a, e := ForTask(task)
		b, err := Body(name)
		if e != nil || err != nil || a != b || a == "" {
			t.Fatal(task, e, err)
		}
	}
	for _, task := range []string{"", "extract", "../ingest-archive", "open-schema-modeling", "imported text"} {
		if s, e := ForTask(task); e == nil || s != "" {
			t.Fatal(task)
		}
	}
}
