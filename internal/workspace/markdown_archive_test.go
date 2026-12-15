package workspace

import (
	"bytes"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iiishop/CoDesk/internal/store"
)

func TestMarkdownArchiveRecovery(t *testing.T) {
	path := filepath.Join(t.TempDir(), "workspace.sqlite")
	db, e := store.Open(t.Context(), path)
	must(t, e)
	defer func() { must(t, db.Close()) }()
	s := New(t.Context(), db)
	files := []ImportFile{
		{Operation: "plain", Folder: "root", Name: "甲.md", Data: []byte("# 归档甲")},
		{Operation: "bad", Folder: "root", Name: "乙.md", Data: []byte("失败标志\x00")},
		{Operation: "bom", Folder: "root", Name: "丙.MD", Data: []byte("\ufeff# 归档丙")},
		{Operation: "wide", Folder: "root", Name: "丁.md", Data: []byte{0xff, 0xfe, 0x2d, 0x4e, 0x87, 0x65}},
	}
	root, e := s.objectRoot()
	must(t, e)
	checkAbsent := func(in ImportFile) {
		t.Helper()
		h := sum(in.Data)
		if _, err := os.Stat(filepath.Join(root, h[:2], h)); !errors.Is(err, os.ErrNotExist) {
			t.Error("unexpected object", in.Operation, err)
		}
		var n int
		must(t, s.db.QueryRow("SELECT (SELECT count(*) FROM blob WHERE hash=?)+(SELECT count(*) FROM archive_receipt WHERE operation=?)", h, in.Operation).Scan(&n))
		if n != 0 {
			t.Error("unexpected rows", in.Operation, n)
		}
	}
	batch, e := s.ArchiveBatch(files)
	must(t, e)
	if len(batch) != len(files) {
		t.Fatal(batch)
	}
	checkAbsent(files[1])
	for i, o := range batch {
		if i == 1 {
			if o.Result != nil || !strings.Contains(o.Error, "空字符") {
				t.Error(o)
			}
		} else if o.Result == nil || o.Error != "" || o.Result.State != "ready" {
			t.Error(o)
		}
	}
	conflict := ImportFile{Operation: "collision", Folder: "root", Name: "甲.md", Data: []byte("失败标志")}
	if r, err := s.Archive(conflict); err == nil || !strings.Contains(err.Error(), "同名") || r != (Receipt{}) {
		t.Error("failed receipt", r, err)
	}
	checkAbsent(conflict)
	hits, e := s.Search("失败标志")
	must(t, e)
	if len(hits) != 0 {
		t.Error(hits)
	}
	if t.Failed() {
		return
	}
	files[1].Data = []byte("修复成功")
	r, e := s.Archive(files[1])
	must(t, e)
	batch[1].Result = &r
	must(t, db.Close())
	db, e = store.Open(t.Context(), path)
	must(t, e)
	s = New(t.Context(), db)
	must(t, RecoverArchive(s))
	for i, want := range []string{"# 归档甲", "修复成功", "# 归档丙", "中文"} {
		receipt := *batch[i].Result
		doc, e := s.GetDocument(receipt.Ref.ID, receipt.Ref.Revision)
		must(t, e)
		if doc.Markdown != want {
			t.Fatal(i, doc.Markdown)
		}
		original, e := os.ReadFile(filepath.Join(root, receipt.Hash[:2], receipt.Hash))
		must(t, e)
		if !bytes.Equal(original, files[i].Data) {
			t.Fatal("changed original", i)
		}
		hits, e := s.Search(strings.TrimPrefix(want, "# "))
		must(t, e)
		if len(hits) != 1 || hits[0].Ref.ID != doc.Ref.ID {
			t.Fatal(i, hits)
		}
		replay, e := s.Archive(files[i])
		must(t, e)
		if replay != receipt {
			t.Fatal("replay", i)
		}
	}
	for _, table := range []string{"document", "entry", "revision", "blob", "archive_receipt", "chunk", "chunk_fts", "chunk_pair"} {
		var n int
		must(t, s.db.QueryRow("SELECT count(*) FROM "+table).Scan(&n))
		if n != len(files) {
			t.Errorf("%s: %d", table, n)
		}
	}
}

func TestMarkdownChatArchive(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), nil)
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	data := []byte{0xfe, 0xff, 0x4e, 0x2d, 0x65, 0x87}
	req := ChatInputRequest{SessionID: h.SessionID, Task: "markdown", Name: "合成.md", Data: base64.StdEncoding.EncodeToString(data)}
	f, e := a.PrepareChatInput(req)
	must(t, e)
	if f.State != "ready" || f.Text != "中文" {
		t.Fatal(f.State)
	}
	if _, e = a.ArchiveChatInput(h.SessionID, f.ID, "root", false); e == nil {
		t.Fatal("unconfirmed")
	}
	r, e := a.ArchiveChatInput(h.SessionID, f.ID, "root", true)
	must(t, e)
	other, e := s.Archive(ImportFile{Operation: "same", Folder: "root", Name: req.Name, Data: data})
	must(t, e)
	if r.Ref != other.Ref || r.Entry != other.Entry || r.Hash != sum(data) {
		t.Fatal("duplicate")
	}
	req.Data = base64.StdEncoding.EncodeToString([]byte("a\x00b"))
	f, e = a.PrepareChatInput(req)
	must(t, e)
	if f.State != "invalid" || f.ID != "" {
		t.Fatal(f.State)
	}
}

func TestMarkdownTextImport(t *testing.T) {
	s := testWorkspace(t)
	if _, e := s.ImportMarkdown(MarkdownFile{Filename: "test.md", Markdown: "a\x00b"}); e == nil || !strings.Contains(e.Error(), "空字符") {
		t.Fatal(e)
	}
}

func TestMarkdownRollbackAfterPublish(t *testing.T) {
	for _, existing := range []bool{false, true} {
		s := testWorkspace(t)
		root, e := s.objectRoot()
		must(t, e)
		in := ImportFile{Operation: "rollback", Folder: "root", Name: "空白.md", Data: []byte("\ufeff")}
		hash := sum(in.Data)
		path := filepath.Join(root, hash[:2], hash)
		if existing {
			_, e = publish(root, bytes.NewReader(in.Data))
			must(t, e)
		}
		// Empty content leaves no embedding gap. Force reconciliation to fail
		// after the object has been linked and before SQLite commits.
		_, e = s.db.Exec(`INSERT INTO settings VALUES('embedding.building','test');
 CREATE TRIGGER fail_promotion BEFORE DELETE ON settings WHEN OLD.key='embedding.building'
 BEGIN SELECT RAISE(ABORT,'failed promotion'); END;`)
		must(t, e)
		if r, e := s.Archive(in); e == nil || !strings.Contains(e.Error(), "failed promotion") || r != (Receipt{}) {
			t.Fatal(r, e)
		}
		var rows int
		must(t, s.db.QueryRow("SELECT (SELECT count(*) FROM blob)+(SELECT count(*) FROM archive_receipt)+(SELECT count(*) FROM document)").Scan(&rows))
		if rows != 0 {
			t.Fatal(rows)
		}
		if existing {
			must(t, verifyFile(path, hash, int64(len(in.Data))))
		} else if _, e = os.Stat(path); !errors.Is(e, os.ErrNotExist) {
			t.Fatal("leaked object", e)
		}
		_, e = s.db.Exec("DROP TRIGGER fail_promotion")
		must(t, e)
		_, e = s.Archive(in)
		must(t, e)
	}
}

func TestMarkdownReceiptRepair(t *testing.T) {
	s := testWorkspace(t)
	in := ImportFile{Operation: "restore", Folder: "root", Name: "合成.md", Data: []byte("归档验证")}
	r, e := s.Archive(in)
	must(t, e)
	root, e := s.objectRoot()
	must(t, e)
	path := filepath.Join(root, r.Hash[:2], r.Hash)
	must(t, os.Remove(path))
	if e = RecoverArchive(s); !errors.Is(e, os.ErrNotExist) {
		t.Fatal(e)
	}
	again, e := s.Archive(in)
	must(t, e)
	must(t, verifyFile(path, r.Hash, int64(len(in.Data))))
	hits, e := s.Recall("归档验证")
	must(t, e)
	if r != again || len(hits) != 1 || hits[0].Doc != r.Ref.ID {
		t.Fatal("replayed receipt did not restore search", hits)
	}
}
