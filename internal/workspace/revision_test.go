package workspace

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
)

func TestEntryReviewConflicts(t *testing.T) {
	for _, mode := range []string{"occupied", "duplicate", "reoccupied", "chain"} {
		t.Run(mode, func(t *testing.T) {
			s := testWorkspace(t)
			put := func(name string) string {
				r, e := s.Archive(ImportFile{Name: name, Folder: "root", Operation: name, Data: []byte(name)})
				must(t, e)
				return r.Entry
			}
			a := put("A.txt")
			other := put("other.txt")
			if mode == "occupied" {
				must(t, s.MoveEntry(other, "root", "B.txt", 1))
			}
			b, e := s.Stage("proposal begin", StageRequest{Task: "task", Operation: "begin"})
			must(t, e)
			move := func(id, name string, rev int64) {
				i := BatchItem{ID: name, Kind: "entry", Entry: id, Title: name, Folder: "root", Base: rev}
				b, e = s.Stage("proposal stage", StageRequest{Task: b.Task, Operation: name, ID: b.ID, Rev: b.Rev, Item: &i})
				must(t, e)
			}
			move(a, "B.txt", 1)
			if mode == "duplicate" {
				move(a, "C.txt", 2)
			}
			if mode == "chain" {
				move(other, "A.txt", 1)
			}
			submit := func(d Batch) Batch {
				p, e := s.Stage("proposal submit", StageRequest{Task: d.Task, Operation: "submit" + d.ID, Rev: d.Rev, ID: d.ID})
				must(t, e)
				return p
			}
			review := func(d Batch, action string) (Batch, error) {
				return s.ReviewBatch(Review{ID: d.ID, Operation: action + d.ID, Action: action, Digest: d.Digest, Rev: d.Rev})
			}
			check := func(name string, rev int64, events int) {
				var got string
				var head, actual int64
				var versions, changes, traces int
				must(t, s.db.QueryRow(`SELECT alias,rev,head_rev,
 (SELECT count(*) FROM object_version WHERE kind='entry' AND object=?1),
 (SELECT count(*) FROM change_set WHERE kind='entry' AND object=?1),
 (SELECT count(*) FROM event_trace WHERE target_type='entry' AND target_id=?1 AND outcome IN ('applied','reverted'))
 FROM entry JOIN object_ref ON entry.id=object_ref.id AND kind='entry' WHERE entry.id=?1`, a).Scan(&got, &actual, &head, &versions, &changes, &traces))
				if got != name || actual != rev || head != rev || versions != events || changes != events || traces != events {
					t.Fatal(got, actual, head, versions, changes, traces)
				}
			}
			b, e = review(submit(b), "apply")
			must(t, e)
			if mode == "occupied" || mode == "duplicate" {
				if b.State != "conflicted" {
					t.Fatal(b.State)
				}
				check("A.txt", 1, 0)
				return
			}
			if b.State != "applied" {
				t.Fatal(b.State)
			}
			check("B.txt", 2, 1)
			if mode == "reoccupied" {
				must(t, s.MoveEntry(other, "root", "A.txt", 1))
			}
			b, e = review(b, "revert")
			must(t, e)
			if mode == "reoccupied" {
				if b.State != "applied" || b.Compensation == "" {
					t.Fatal(b)
				}
				check("B.txt", 2, 1)
				d, e := s.ShowBatch(b.Compensation)
				must(t, e)
				p := submit(d)
				if _, e = review(p, "apply"); !errors.Is(e, ErrConflict) {
					t.Fatal(e)
				}
				check("B.txt", 2, 1)
				must(t, s.MoveEntry(other, "root", "free.txt", 2))
				result, e := review(p, "apply")
				must(t, e)
				if result.State != "applied" {
					t.Fatal(result)
				}
				b, e = s.ShowBatch(b.ID)
				must(t, e)
			}
			if b.State != "reverted" {
				t.Fatal(b)
			}
			check("A.txt", 3, 2)
		})
	}
}

func TestPendingRevision(t *testing.T) {
	for _, mode := range []string{"pending", "cached", "other-space"} {
		t.Run(mode, func(t *testing.T) {
			s := testWorkspace(t)
			q := ImportFile{Name: "a.md", Operation: "v1", Folder: "root", Data: []byte("# A\none\n# B\ntwo")}
			r, e := s.Archive(q)
			must(t, e)
			var hash string
			must(t, s.db.QueryRow("SELECT quote_hash FROM current_chunk ORDER BY seq LIMIT 1").Scan(&hash))
			if mode != "pending" {
				_, e = s.db.Exec("INSERT INTO embedding VALUES('cached',?,?)", hash, []byte{0, 0, 128, 63})
				must(t, e)
				_, e = s.db.Exec("DELETE FROM index_job WHERE chunk_hash=?", hash)
				must(t, e)
				must(t, store.SetSetting(s.ctx, s.db, "embedding.active", mode))
			}
			q.Base = r.Ref
			q.Operation = "v2"
			q.Data = []byte("# A\none\n# B\nthree")
			r, e = s.Archive(q)
			must(t, e)
			var active, total int
			must(t, s.db.QueryRow(`SELECT count(*),count(c.id) FROM index_job j LEFT JOIN current_chunk c ON j.object=c.doc AND j.rev=c.rev AND j.chunk_hash=c.quote_hash`).Scan(&total, &active))
			want := 2
			if mode == "cached" {
				want = 1
				var hits []ranked
				must(t, s.readRecall(func(read *recallRead) error {
					var err error
					hits, err = read.scanVectors(mode, []byte{0, 0, 128, 63}, 100, "")
					return err
				}))
				if len(hits) != 1 || hits[0].score != 1 {
					t.Fatal(hits)
				}
				citation, e := s.Source(hits[0].id)
				must(t, e)
				if citation.Rev != 2 || citation.QuoteHash != hash {
					t.Fatal(citation)
				}
			}
			if active != want || total != want {
				t.Fatalf("active=%d total=%d want=%d", active, total, want)
			}
			must(t, s.DeleteObject(r.Ref))
			must(t, s.db.QueryRow("SELECT count(*) FROM index_job").Scan(&total))
			if total != 0 {
				t.Fatal("stale jobs", total)
			}
		})
	}
}

func archiveImages(t *testing.T) map[string][]byte {
	var jpg bytes.Buffer
	must(t, jpeg.Encode(&jpg, image.NewRGBA(image.Rect(0, 0, 2, 2)), nil))
	decode := func(b string) []byte { d, e := base64.StdEncoding.DecodeString(b); must(t, e); return d }
	return map[string][]byte{
		"png":  decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
		"jpeg": jpg.Bytes(), "jpg": jpg.Bytes(),
		"webp": decode("UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA="),
	}
}

func TestTruncatedImages(t *testing.T) {
	s := testWorkspace(t)
	for ext, full := range archiveImages(t) {
		t.Run(ext, func(t *testing.T) {
			bad := bytes.Clone(full[:len(full)-2])
			switch ext {
			case "png":
				bad = bad[:33]
			case "webp":
				bad = bad[:30]
				binary.LittleEndian.PutUint32(bad[4:], 22)
				binary.LittleEndian.PutUint32(bad[16:], 10)
			}
			for i, data := range [][]byte{full, bad} {
				name := fmt.Sprintf("%d.%s", i, ext)
				r, e := s.Archive(ImportFile{Operation: name, Name: name, Data: data, Folder: "root"})
				if i == 0 && (e != nil || r.State != "pending_vision") {
					t.Fatal(r, e)
				}
				if i == 1 && e == nil {
					t.Fatal("accepted truncated", r)
				}
			}
		})
	}
}

func TestArchiveAdmission(t *testing.T) {
	s := testWorkspace(t)
	root, e := s.objectRoot()
	must(t, e)
	// Pin the sole connection and fill every WorkspaceHost wait slot.
	tx, e := s.db.Begin()
	must(t, e)
	ctx, cancel := context.WithCancel(t.Context())
	var wg sync.WaitGroup
	release := sync.OnceFunc(func() {
		cancel()
		wg.Wait()
		must(t, tx.Rollback())
	})
	defer release()
	before := s.db.Stats().WaitCount
	for range 64 {
		wg.Go(func() {
			waiter, e := s.db.BeginTx(ctx, nil)
			if e == nil {
				e = waiter.Rollback()
			}
			if !errors.Is(e, context.Canceled) {
				t.Errorf("waiter: %v", e)
			}
		})
	}
	deadline := time.Now().Add(5 * time.Second)
	for s.db.Stats().WaitCount-before != 64 {
		if time.Now().After(deadline) {
			t.Fatal("queue did not fill")
		}
		runtime.Gosched()
	}
	file := ImportFile{Operation: "one", Name: "one.txt", Folder: "root", Data: []byte("sample")}
	batch := ImportFile{Operation: "two", Name: "two.txt", Folder: "root", Data: []byte("another")}
	single := func() error { _, e := s.Archive(file); return e }
	multiple := func() error { _, e := s.ArchiveBatch([]ImportFile{batch}); return e }
	s.archive.Lock()
	done := make(chan error, 2)
	go func() { done <- single() }()
	go func() { done <- multiple() }()
	for i := 0; i < 2; i++ {
		select {
		case e := <-done:
			if !errors.Is(e, store.ErrBusy) {
				t.Errorf("saturation: %v", e)
			}
		case <-time.After(2 * time.Second):
			s.archive.Unlock()
			release()
			for ; i < 2; i++ {
				<-done
			}
			t.Fatal("archive queued behind mutex before admission")
		}
	}
	s.archive.Unlock()
	release()
	if _, err := os.Stat(root); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unexpected publication", err)
	}
	var n int
	must(t, s.db.QueryRow("SELECT (SELECT count(*) FROM blob)+(SELECT count(*) FROM archive_receipt)").Scan(&n))
	if n != 0 {
		t.Fatal("busy wrote rows", n)
	}
	must(t, single())
	must(t, multiple())
	must(t, s.db.QueryRow("SELECT count(*) FROM archive_receipt").Scan(&n))
	if n != 2 {
		t.Fatal("failed to recover", n)
	}
}
