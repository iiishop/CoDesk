// Package skills loads only the immutable, signed resources shipped with CoDesk.
package skills

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"sync"
)

//go:embed *.skill manifest.json manifest.sig key.hex
var files embed.FS

var load = sync.OnceValues(func() (map[string]string, error) { return verify(files) })
var invalid = errors.New("invalid bundled skill signature or content")

func verify(f fs.FS) (map[string]string, error) {
	key, err := files.ReadFile("key.hex")
	if err != nil {
		return nil, err
	}
	pub, err := hex.DecodeString(string(key))
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return nil, invalid
	}
	b, err := fs.ReadFile(f, "manifest.json")
	if err != nil {
		return nil, err
	}
	sig, err := fs.ReadFile(f, "manifest.sig")
	if err != nil {
		return nil, err
	}
	b = bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
	if !ed25519.Verify(pub, b, sig) {
		return nil, invalid
	}
	var m struct {
		CLI    int
		Skills []struct{ Name, Version, Description, Permission, SHA256 string }
	}
	if json.Unmarshal(b, &m) != nil || m.CLI != 1 || len(m.Skills) != 3 {
		return nil, invalid
	}
	out := map[string]string{}
	for _, s := range m.Skills {
		body, err := fs.ReadFile(f, s.Name+".skill")
		if err != nil {
			return nil, err
		}
		body = bytes.ReplaceAll(body, []byte("\r\n"), []byte("\n"))
		if s.Permission != "read,stage" || s.Version != "1.0.0" || s.SHA256 != fmt.Sprintf("%x", sha256.Sum256(body)) || out[s.Name] != "" {
			return nil, invalid
		}
		out[s.Name] = string(body)
	}
	return out, nil
}
func Verify() error { _, err := load(); return err }
func Body(name string) (string, error) {
	entries, err := load()
	if err != nil {
		return "", err
	}
	if entries[name] == "" {
		return "", errors.New("unknown skill")
	}
	return entries[name], nil
}

// ForTask takes a trusted task type, never a document, path or user prompt.
// The caller owns the returned instructions for one turn only.
func ForTask(task string) (string, error) {
	switch task {
	case "archive_plan":
		return Body("ingest-archive")
	case "meeting_brief", "compare_sources":
		return Body("cross-doc-synthesis")
	case "model_schema":
		return Body("open-schema-modeling")
	default:
		return "", errors.New("no skill for this task")
	}
}
