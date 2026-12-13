package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestReviewQueueRollbackCache(t *testing.T) {
	for _, mode := range []string{"abort=false", "abort=true", "commit"} {
		fail := mode != "abort=false"
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			var calls atomic.Int32
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var q struct {
					Model    string
					Input    []string
					Encoding string `json:"encoding_format"`
				}
				n := calls.Add(1)
				if r.Method != "POST" || r.URL.Path != "/embeddings" || r.Header.Get("Authorization") != "Bearer fixture" || json.NewDecoder(r.Body).Decode(&q) != nil || q.Model != "qa" || q.Encoding != "float" {
					t.Error("bad request")
					w.WriteHeader(400)
					return
				}
				if len(q.Input) == 1 && q.Input[0] == "合规" {
					fmt.Fprint(w, `{"data":[{"index":0,"embedding":[1,0]}]}`)
					return
				}
				if len(q.Input) != 3 || q.Input[0] != "入职" || q.Input[1] != "风险" || q.Input[2] != "合规" {
					t.Error(q.Input)
					w.WriteHeader(400)
					return
				}
				v := "1.0001"
				if fail && n == 1 {
					v = "0.9999"
				}
				fmt.Fprintf(w, `{"data":[{"index":0,"embedding":[1,%s]},{"index":1,"embedding":[1,1]},{"index":2,"embedding":[1,0]}]}`, v)
			}))
			defer api.Close()
			var s *Service
			var a *Agent
			open := func() {
				db, e := store.Open(t.Context(), filepath.Join(root, store.Filename))
				must(t, e)
				s = New(t.Context(), db)
				must(t, RecoverArchive(s))
				a, e = NewAgent(s, root, func() *pi.Bridge { return nil })
				must(t, e)
			}
			open()
			defer func() { must(t, s.db.Close()) }()
			_, e := a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "chat", APIKey: "fixture"})
			must(t, e)
			q := EmbedRequest{Confirmed: true, BaseURL: api.URL, Model: "qa", Version: "v1", Budget: 100, Query: "合规"}
			for _, name := range []string{"入职", "风险"} {
				_, e = s.Archive(ImportFile{Operation: name, Name: name + ".txt", Folder: "root", Data: []byte(name)})
				must(t, e)
				hits, e := s.Recall(name)
				must(t, e)
				if len(hits) != 1 {
					t.Fatal(hits)
				}
				q.Chunks = append(q.Chunks, hits[0].ID)
			}
			want := int32(3)
			if fail {
				want++
				expected := "forced cleanup failure"
				fault := "CREATE TEMP TRIGGER reject_cleanup BEFORE DELETE ON index_job BEGIN SELECT RAISE(ABORT,'forced cleanup failure'); END"
				if mode == "commit" {
					// Allow every statement, including queue reconciliation, to finish.
					expected = "FOREIGN KEY constraint failed"
					fault = `CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
 CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
 CREATE TEMP TRIGGER reject_cleanup AFTER INSERT ON embedding BEGIN INSERT INTO child VALUES(1); END`
				}
				_, e = s.db.Exec(fault)
				must(t, e)
				_, e = a.legacyEmbed(q)
				if e == nil || !strings.Contains(e.Error(), expected) {
					t.Fatal(e)
				}
				if s.vectors.space != "" || len(s.vectors.data) != 0 || s.vectors.size != 0 {
					t.Error("failed write published vectors")
				}
				var vectors, jobs, pointers int
				must(t, s.db.QueryRow("SELECT (SELECT count(*) FROM embedding),(SELECT count(*) FROM index_job),(SELECT count(*) FROM settings WHERE key IN ('embedding.active','embedding.building'))").Scan(&vectors, &jobs, &pointers))
				t.Log("post-rollback vectors jobs pointers", vectors, jobs, pointers)
				if vectors != 0 || jobs != 2 || pointers != 0 {
					t.Fatal("incomplete SQL rollback")
				}
				_, e = s.db.Exec("DROP TRIGGER reject_cleanup")
				must(t, e)
				a.nextEmbed = time.Time{}
			}
			top := func() string {
				out, e := a.legacyEmbed(q)
				must(t, e)
				if out.Mode != "hybrid" || len(out.Hits) != 2 {
					t.Fatal(out)
				}
				return out.Hits[0].Body
			}
			first := top()
			space := s.vectors.space
			if space == "" || len(s.vectors.data) != 2 {
				t.Fatal("successful recall did not publish both vectors")
			}
			var left, right []byte
			read := func(id string) []byte {
				var b []byte
				must(t, s.db.QueryRow("SELECT e.vector FROM current_chunk c JOIN embedding e ON e.input_hash=c.quote_hash JOIN settings st ON st.key='embedding.active' AND st.value=e.space_id WHERE c.id=?", id).Scan(&b))
				return b
			}
			left = read(q.Chunks[0])
			right = read(q.Chunks[1])
			query, err := unit([]float32{1, 0})
			must(t, err)
			l, r := cosine(query, left), cosine(query, right)
			t.Logf("committed cosine: 入职 %.8f 风险 %.8f", l, r)
			if l >= r {
				t.Fatal("fixture expected 风险 first")
			}
			q.Chunks = nil
			a.nextEmbed = time.Time{}
			warm := top()
			must(t, s.db.Close())
			open()
			// Even a complete scan must remain private until the reader commits.
			stop := errors.New("abort after scan")
			err = s.readRecall(func(r *recallRead) error {
				if _, e := r.scanVectors(space, query, 1<<63-1, ""); e != nil {
					return e
				}
				if len(r.pending.data) != 2 || s.vectors.space != "" || len(s.vectors.data) != 0 {
					t.Fatal("scan did not isolate pending cache")
				}
				return stop
			})
			if !errors.Is(err, stop) || s.vectors.space != "" || len(s.vectors.data) != 0 {
				t.Fatalf("failed scan published cache: %v", err)
			}
			cold := top()
			t.Log("success/warm/reopened", first, warm, cold, "requests", calls.Load())
			if calls.Load() != want || cold != "风险" {
				t.Fatal("bad control")
			}
			if first != cold || warm != cold {
				t.Error("ranking disagrees with committed vectors after queue rollback")
			}
		})
	}
}
