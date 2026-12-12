package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"unicode/utf8"
)

func TestArchiveImport(t *testing.T) {
	s := testWorkspace(t)
	in := ImportFile{Operation: "a", Folder: "root", Name: "入职.txt", Data: []byte(strings.Repeat("入职风险", 200))}
	r, e := s.Archive(in)
	must(t, e)
	again, e := s.Archive(in)
	must(t, e)
	if again != r {
		t.Fatal("lost receipt")
	}
	folder, e := s.Folder("", "root", "资料", 0)
	must(t, e)
	sub, e := s.Folder("", folder, "下级", 0)
	must(t, e)
	if _, e = s.Folder(folder, sub, "循环", 1); e == nil {
		t.Fatal("cycle")
	}
	in.Operation = "b"
	in.Folder = folder
	other, e := s.Archive(in)
	must(t, e)
	if other.Entry == r.Entry || other.Ref != r.Ref {
		t.Fatal("duplicate blob")
	}
	must(t, s.MoveEntry(other.Entry, sub, "新名", 1))
	root, e := s.objectRoot()
	must(t, e)
	b, e := os.ReadFile(filepath.Join(root, r.Hash[:2], r.Hash))
	must(t, e)
	if sum(b) != r.Hash {
		t.Fatal("object changed")
	}
	rows, e := s.db.Query("SELECT start,end,body,quote_hash FROM current_chunk")
	must(t, e)
	n := 0
	for rows.Next() {
		var i, j int
		var body, hash string
		must(t, rows.Scan(&i, &j, &body, &hash))
		if !utf8.ValidString(body) || len(body) > 400 || body != string(b[i:j]) || sum([]byte(body)) != hash {
			t.Fatal("citation")
		}
		n++
	}
	must(t, errors.Join(rows.Err(), rows.Close()))
	if n < 2 {
		t.Fatal(n)
	}
	in.Data = []byte("变更")
	if _, e = s.Archive(in); !errors.Is(e, ErrConflict) {
		t.Fatal("operation reused", e)
	}
	in.Operation = "c"
	in.Base = r.Ref
	next, e := s.Archive(in)
	must(t, e)
	if next.Watermark != int64(n) || next.Ref.Revision != 2 {
		t.Fatal(next)
	}
	must(t, s.db.QueryRow("SELECT count(*) FROM current_chunk").Scan(&n))
	if n != 1 {
		t.Fatal(n)
	}
}
func TestOrphanGrace(t *testing.T) {
	s := testWorkspace(t)
	in := ImportFile{Operation: "bad", Folder: "root", Name: "bad.txt", Data: []byte{255}}
	if _, e := s.Archive(in); e == nil {
		t.Fatal("bad text")
	}
	root, e := s.objectRoot()
	must(t, e)
	h := sum(in.Data)
	p := filepath.Join(root, h[:2], h)
	if _, e = os.Stat(p); e != nil {
		t.Fatal(e)
	}
	_, e = s.db.Exec("UPDATE blob SET collect_after=0")
	must(t, e)
	must(t, RecoverArchive(New(t.Context(), s.db)))
	if _, e = os.Stat(p); !os.IsNotExist(e) {
		t.Fatal("unreferenced blob not collected", e)
	}
}
func TestIncrementalRecall(t *testing.T) {
	s := testWorkspace(t)
	for i := 0; i < 12; i++ {
		name := fmt.Sprintf("文件%d.txt", i)
		_, e := s.Archive(ImportFile{Operation: name, Folder: "root", Name: name, Data: []byte(strings.Repeat("入职风险"+name, 80))})
		must(t, e)
	}
	hits, e := s.Recall("入职")
	must(t, e)
	if len(hits) != 8 {
		t.Fatal(len(hits))
	}
	var id string
	must(t, s.db.QueryRow("SELECT id FROM chunk ORDER BY seq DESC LIMIT 1").Scan(&id))
	w, e := s.Window(id)
	must(t, e)
	b, e := json.Marshal(w)
	must(t, e)
	if len(b) > 6400 || !w.Truncated || len(w.History) == 0 {
		t.Fatal(len(b), len(w.History))
	}
	seen := map[string]int{}
	for _, c := range w.History {
		seen[c.Doc]++
		if c.Doc == w.New.Doc || seen[c.Doc] > 2 {
			t.Fatal(c)
		}
	}
}

func TestBatchFiles(t *testing.T) {
	s := testWorkspace(t)
	files := []ImportFile{{Operation: "1", Folder: "root", Name: "a.txt", Data: []byte("入职风险")}, {Operation: "2", Folder: "root", Name: "bad.txt", Data: []byte{255}}, {Operation: "3", Folder: "root", Name: "b.txt", Data: []byte("财务风险")}}
	out, e := s.ArchiveBatch(files)
	must(t, e)
	if len(out) != 3 || out[1].Error == "" || out[0].Result == nil || out[2].Result == nil || out[2].Result.Watermark != 0 {
		t.Fatal(out)
	}
	hits, e := s.Recall("风险")
	must(t, e)
	if len(hits) != 2 {
		t.Fatal(hits)
	}
	for _, h := range hits {
		w, e := s.Window(h.ID)
		must(t, e)
		if len(w.History) != 0 {
			t.Fatal("sibling recalled")
		}
	}
}
