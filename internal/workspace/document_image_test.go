package workspace

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReadDocumentImage(t *testing.T) {
	s := testWorkspace(t)
	for ext, data := range archiveImages(t) {
		t.Run(ext, func(t *testing.T) {
			r, e := s.Archive(ImportFile{Operation: ext, Folder: "root", Name: "图." + strings.ToUpper(ext), Data: data})
			must(t, e)
			mime := ext
			if mime == "jpg" {
				mime = "jpeg"
			}
			url, e := s.ReadDocumentImage("assets/" + r.Hash + "." + ext)
			must(t, e)
			if url != "data:image/"+mime+";base64,"+base64.StdEncoding.EncodeToString(data) {
				t.Fatal("wrong MIME or bytes")
			}
		})
	}
}

func rejectDocumentImage(t *testing.T, s *Service, path string) {
	t.Helper()
	if url, e := s.ReadDocumentImage(path); e == nil || url != "" {
		t.Fatalf("expected rejection for %q, got %d bytes and %v", path, len(url), e)
	}
}

func TestReadDocumentImageScope(t *testing.T) {
	s := testWorkspace(t)
	data := archiveImages(t)["png"]
	r, e := s.Archive(ImportFile{Operation: "a", Folder: "root", Name: "图.png", Data: data})
	must(t, e)
	path := "assets/" + r.Hash + ".png"
	for _, bad := range []string{
		"../" + path, "/" + path, "assets/../" + path, "assets/%2e%2e/" + path,
		strings.Replace(path, "/", "\\", 1), path + "?x", path + "\n",
		"assets/" + strings.ToUpper(r.Hash) + ".png", "assets/" + r.Hash + ".jpg", path + ".svg",
	} {
		rejectDocumentImage(t, s, bad)
	}
	other := testWorkspace(t)
	root, e := other.objectRoot()
	must(t, e)
	_, e = publish(root, bytes.NewReader(data))
	must(t, e)
	rejectDocumentImage(t, other, path)
	_, e = s.db.Exec("UPDATE blob SET state='missing'")
	must(t, e)
	rejectDocumentImage(t, s, path)
	_, e = s.db.Exec("UPDATE blob SET state='ready'")
	must(t, e)
	_, e = s.ReadDocumentImage(path)
	must(t, e)
	must(t, s.DeleteObject(r.Ref))
	rejectDocumentImage(t, s, path)
}

func TestReadDocumentImageObject(t *testing.T) {
	for _, kind := range []string{"objects", "shard", "file", "local-link", "source", "length", "digest", "forged", "superseded"} {
		t.Run(kind, func(t *testing.T) {
			s := testWorkspace(t)
			data := archiveImages(t)["png"]
			if kind == "digest" {
				data = append(data, 0)
			}
			r, e := s.Archive(ImportFile{Operation: "a", Folder: "root", Name: "图.png", Data: data})
			must(t, e)
			root, e := s.objectRoot()
			must(t, e)
			shard := filepath.Join(root, r.Hash[:2])
			file := filepath.Join(shard, r.Hash)
			switch kind {
			case "local-link":
				must(t, os.Rename(file, filepath.Join(shard, "original")))
				must(t, os.Symlink("original", file))
			case "source":
				_, e = s.db.Exec("UPDATE revision SET source='fake.txt'")
				must(t, e)
			case "length":
				must(t, os.Truncate(file, 33))
			case "digest":
				// Changing only the byte after IEND preserves size and decodability.
				data[len(data)-1] = 1
				must(t, os.WriteFile(file, data, 0600))
			case "forged":
				// Simulate a legacy archive with a valid header and matching digest but no pixels.
				hash, e := publish(root, bytes.NewReader(data[:33]))
				must(t, e)
				_, e = s.db.Exec("INSERT INTO blob VALUES(?,33,'.png','ready',NULL)", hash)
				must(t, e)
				_, e = s.db.Exec("UPDATE revision SET hash=?", hash)
				must(t, e)
				r.Hash = hash
			case "superseded":
				_, e = s.SaveDocument(DocumentDraft{Ref: r.Ref, Title: "修改", Markdown: "正文"})
				must(t, e)
			default:
				target := map[string]string{"objects": root, "shard": shard, "file": file}[kind]
				moved := filepath.Join(t.TempDir(), "original")
				must(t, os.Rename(target, moved))
				must(t, os.Symlink(moved, target))
			}
			rejectDocumentImage(t, s, "assets/"+r.Hash+".png")
		})
	}
}
