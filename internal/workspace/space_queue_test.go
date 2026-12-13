package workspace

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

func TestEmbeddingSpaceMigration(t *testing.T) {
	for _, model := range []string{"B", "B-wide"} {
		t.Run(model, func(t *testing.T) {
			var calls atomic.Int32
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				var body struct {
					Model string
					Input []string
				}
				if r.URL.Path != "/embeddings" || r.Header.Get("Authorization") != "Bearer fixture" || json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Input) != 1 {
					t.Error("unexpected outbound request")
					w.WriteHeader(400)
					return
				}
				v := "[1,0]"
				if body.Model == "B-wide" {
					v = "[1,0,0]"
				}
				fmt.Fprintf(w, `{"data":[{"index":0,"embedding":%s}]}`, v)
			}))
			defer api.Close()
			root := t.TempDir()
			path := filepath.Join(root, store.Filename)
			var s *Service
			var a *Agent
			open := func() {
				db, e := store.Open(t.Context(), path)
				must(t, e)
				s = New(t.Context(), db)
				must(t, RecoverArchive(s))
				a, e = NewAgent(s, root, func() *pi.Bridge { return nil })
				must(t, e)
			}
			open()
			defer func() { must(t, s.db.Close()) }()
			config := ModelSettings{Provider: "openai-compatible", Model: "chat", BaseURL: api.URL, APIKey: "fixture"}
			configure := func() { _, e := a.SetModelConfig(config); must(t, e) }
			configure()
			add := func(name, op string, base Ref) Receipt {
				r, e := s.Archive(ImportFile{Operation: op, Folder: "root", Name: name + ".md", Base: base, Data: []byte(name)})
				must(t, e)
				return r
			}
			chunk := func(text string) string {
				hits, e := s.Recall(text)
				must(t, e)
				if len(hits) != 1 {
					t.Fatal(hits)
				}
				return hits[0].ID
			}
			var authorized int32
			embed := func(text, model string) string {
				a.nextEmbed = time.Time{}
				authorized++
				out, e := a.legacyEmbed(EmbedRequest{BaseURL: api.URL, Model: model, Version: "1", Confirmed: true, Budget: 100, Chunks: []string{chunk(text)}})
				must(t, e)
				if out.Mode != "hybrid" || out.Space == "" || calls.Load() != authorized {
					t.Fatal(out, calls.Load(), authorized)
				}
				return out.Space
			}
			check := func(active string, jobs int) {
				t.Helper()
				got, e := s.db.Get(t.Context(), "embedding.active")
				must(t, e)
				var total, stale int
				must(t, s.db.QueryRow(`SELECT count(*),count(*) FILTER(WHERE NOT EXISTS(
 SELECT 1 FROM current_chunk c WHERE c.doc=j.object AND c.rev=j.rev AND c.quote_hash=j.chunk_hash))
 FROM index_job j WHERE action='embed'`).Scan(&total, &stale))
				if got != active || total != jobs || stale != 0 || calls.Load() != authorized {
					t.Fatalf("active=%q want=%q jobs=%d want=%d stale=%d calls=%d authorized=%d", got, active, total, jobs, stale, calls.Load(), authorized)
				}
			}
			history := func(want int) {
				t.Helper()
				w, e := s.Window(chunk("风险"))
				must(t, e)
				if len(w.History) != want {
					t.Fatal(w.History)
				}
			}
			r := add("入职", "first", Ref{})
			old := embed("入职", "A")
			r = add("入职", "same", r.Ref)
			check(old, 0)
			risk := add("风险", "second", Ref{})
			// A failed queue write must roll back the vector and the candidate
			// pointer as well. Only a new explicit call may resend this input.
			_, e := s.db.Exec(`CREATE TEMP TRIGGER reject_job BEFORE INSERT ON index_job
 BEGIN SELECT RAISE(ABORT,'forced queue failure'); END`)
			must(t, e)
			authorized++
			a.nextEmbed = time.Time{}
			_, e = a.legacyEmbed(EmbedRequest{BaseURL: api.URL, Model: model, Version: "1", Confirmed: true, Budget: 100, Chunks: []string{chunk("风险")}})
			if e == nil || !strings.Contains(e.Error(), "forced queue failure") {
				t.Fatal(e)
			}
			check(old, 1)
			var vectors int
			must(t, s.db.QueryRow("SELECT count(*) FROM embedding").Scan(&vectors))
			building, e := s.db.Get(t.Context(), "embedding.building")
			must(t, e)
			if vectors != 1 || building != "" {
				t.Fatal(vectors, building)
			}
			_, e = s.db.Exec("DROP TRIGGER reject_job")
			must(t, e)
			next := embed("风险", model)
			if next == old {
				t.Fatal("space collision")
			}
			// A lacks the new input, B lacks the historical input.
			check(old, 2)
			history(0)
			assertJob := func(r Receipt, space string) {
				var n int
				must(t, s.db.QueryRow("SELECT count(*) FROM index_job WHERE object=? AND rev=? AND model_version=? AND action='embed'", r.Ref.ID, r.Ref.Revision, space).Scan(&n))
				if n != 1 {
					t.Fatal("missing or duplicate", r.Ref, space, n)
				}
			}
			assertJob(r, next)
			assertJob(risk, old)
			embed("风险", model)
			check(old, 2)
			// Simulate a persisted gap left by a previous version.
			_, e = s.db.Exec("DELETE FROM index_job WHERE model_version=?", next)
			must(t, e)
			must(t, s.db.Close())
			open()
			check(old, 2)
			r = add("入职", "again", r.Ref)
			assertJob(r, next)
			// Pin a fresh window after the new historical revision.
			risk = add("风险", "fresh-window", risk.Ref)
			assertJob(risk, old)
			check(old, 2)
			if embed("入职", model) != next {
				t.Fatal("space changed")
			}
			check(next, 0)
			history(1)
			if embed("风险", "A") != old {
				t.Fatal("old space lost")
			}
			check(old, 0)
			history(1)
			configure()
			check("", 2)
			history(0)
			embed("风险", model)
			check(next, 0)
			history(1)
			third := add("交付", "third", Ref{})
			thirdSpace := embed("交付", "C")
			check(next, 3)
			must(t, s.DeleteObject(r.Ref))
			check(next, 2)
			must(t, s.DeleteObject(third.Ref))
			assertJob(risk, thirdSpace)
			check(next, 1)
			embed("风险", model)
			check(next, 0)
		})
	}
}
