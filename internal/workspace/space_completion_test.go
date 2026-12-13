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

	"github.com/iiishop/CoDesk/internal/pi"
	"github.com/iiishop/CoDesk/internal/store"
)

func TestReviewCompleteByRemoval(t *testing.T) {
	for _, scenario := range []string{"complete-at-embed", "delete-before-response", "edit-last-gap", "delete-last-gap", "replace-last-gap", "retain-gap", "reset-before-delete", "replace-with-gap", "stuck-on-disk", "retry-after-rollback"} {
		t.Run(scenario, func(t *testing.T) {
			root := t.TempDir()
			open := func() *Service {
				db, e := store.Open(t.Context(), filepath.Join(root, store.Filename))
				must(t, e)
				s := New(t.Context(), db)
				must(t, RecoverArchive(s))
				return s
			}
			s := open()
			defer func() { must(t, s.db.Close()) }()
			var calls atomic.Int32
			var gap Receipt
			ready := make(chan Ref, 1)
			beforeResponse := s
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				var body struct {
					Model string
					Input []string
				}
				if r.URL.Path != "/embeddings" || r.Header.Get("Authorization") != "Bearer fixture" || json.NewDecoder(r.Body).Decode(&body) != nil || body.Model != "embed" || len(body.Input) != 2 || body.Input[0] != "入职" || body.Input[1] != "风险" {
					t.Error("unexpected request")
					w.WriteHeader(400)
					return
				}
				if scenario == "delete-before-response" {
					if err := beforeResponse.DeleteObject(<-ready); err != nil {
						t.Error(err)
						w.WriteHeader(400)
						return
					}
				}
				fmt.Fprint(w, `{"data":[{"index":1,"embedding":[1,0]},{"index":0,"embedding":[1,0]}]}`)
			}))
			defer api.Close()
			a, e := NewAgent(s, root, func() *pi.Bridge { return nil })
			must(t, e)
			cfg := ModelSettings{Provider: "openai-compatible", Model: "chat", BaseURL: api.URL, APIKey: "fixture"}
			_, e = a.SetModelConfig(cfg)
			must(t, e)
			add := func(text string) Receipt {
				r, e := s.Archive(ImportFile{Operation: text, Folder: "root", Name: text + ".md", Data: []byte(text)})
				must(t, e)
				return r
			}
			chunk := func(text string) string {
				hits, e := s.Recall(text)
				must(t, e)
				if len(hits) != 1 {
					t.Fatal(text, hits)
				}
				return hits[0].ID
			}
			add("入职")
			add("风险")
			c1, c2 := chunk("入职"), chunk("风险")
			if scenario != "complete-at-embed" {
				gap = add("资料")
			}
			ready <- gap.Ref
			res, e := a.legacyEmbed(EmbedRequest{BaseURL: api.URL, Model: "embed", Version: "v1", Confirmed: true, Budget: 100, Chunks: []string{c1, c2}})
			must(t, e)
			if res.Mode != "hybrid" || res.Space == "" {
				t.Fatal(res)
			}
			if scenario == "reset-before-delete" {
				cfg.ClearKey = true
				cfg.APIKey = ""
				_, e = a.SetModelConfig(cfg)
				must(t, e)
			}
			if scenario == "retry-after-rollback" {
				// Fail after the candidate pointer has been promoted. The document,
				// both pointers and the outstanding job must roll back together.
				_, e = s.db.Exec(`CREATE TEMP TRIGGER fail_reconcile BEFORE DELETE ON index_job
 WHEN EXISTS(SELECT 1 FROM settings WHERE key='embedding.active')
 BEGIN SELECT RAISE(ABORT,'forced cleanup failure'); END`)
				must(t, e)
				if err := s.DeleteObject(gap.Ref); err == nil || !strings.Contains(err.Error(), "forced cleanup failure") {
					t.Fatal(err)
				}
				var intact bool
				must(t, s.db.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM settings WHERE key='embedding.active')
 AND EXISTS(SELECT 1 FROM settings WHERE key='embedding.building' AND value=?)
 AND EXISTS(SELECT 1 FROM current_chunk c JOIN index_job j ON j.object=c.doc AND j.rev=c.rev AND j.chunk_hash=c.quote_hash WHERE c.doc=?)`, res.Space, gap.Ref.ID).Scan(&intact))
				if !intact {
					t.Fatal("partial promotion")
				}
				_, e = s.db.Exec("DROP TRIGGER fail_reconcile")
				must(t, e)
				must(t, s.DeleteObject(gap.Ref))
			}
			if scenario == "delete-last-gap" || scenario == "reset-before-delete" {
				must(t, s.DeleteObject(gap.Ref))
			}
			if scenario == "edit-last-gap" {
				_, e = s.SaveDocument(DocumentDraft{Ref: gap.Ref, Title: "资料", Markdown: "新内容"})
				must(t, e)
			}
			if scenario == "replace-last-gap" {
				_, e = s.Archive(ImportFile{Operation: "replace", Folder: "root", Name: "资料.md", Base: gap.Ref, Data: []byte("入职")})
				must(t, e)
			}
			if scenario == "replace-with-gap" {
				// All old chunks are covered in the interval between retiring this
				// revision and indexing the replacement. Never promote in that interval.
				_, e = s.Archive(ImportFile{Operation: "uncovered", Folder: "root", Name: "资料.md", Base: gap.Ref, Data: []byte("未嵌入的新版")})
				must(t, e)
			}
			check := func(phase string) {
				t.Helper()
				active, e := s.db.Get(t.Context(), "embedding.active")
				must(t, e)
				building, e := s.db.Get(t.Context(), "embedding.building")
				must(t, e)
				var jobs, missing int
				must(t, s.db.QueryRow("SELECT count(*) FROM index_job WHERE action='embed'").Scan(&jobs))
				must(t, s.db.QueryRow("SELECT count(*) FROM current_chunk c WHERE NOT EXISTS(SELECT 1 FROM embedding e WHERE e.space_id=? AND e.input_hash=c.quote_hash)", res.Space).Scan(&missing))
				w, e := s.Window(c2)
				must(t, e)
				t.Logf("%s active=%v building=%v jobs=%d missing=%d history=%d calls=%d", phase, active == res.Space, building == res.Space, jobs, missing, len(w.History), calls.Load())
				if calls.Load() != 1 {
					t.Error("unexpected outbound")
				}
				switch scenario {
				case "reset-before-delete":
					if active != "" || building != "" || jobs != 2 || len(w.History) != 0 {
						t.Error("reset resurrected space or lost jobs")
					}
				case "retain-gap", "replace-with-gap":
					if active != "" || building != res.Space || jobs != 1 || missing != 1 || len(w.History) != 0 {
						t.Error("incomplete space")
					}
				default:
					if missing != 0 || jobs != 0 || active != res.Space || building != "" || len(w.History) != 1 || w.History[0].ID != c1 {
						t.Errorf("%s: fully covered space not usable", phase)
					}
				}
			}
			if scenario == "stuck-on-disk" {
				// Reproduce a pre-fix database: the last gap and job have gone,
				// but only a candidate pointer survived.
				checkPending := func() {
					v, e := s.db.Get(t.Context(), "embedding.building")
					must(t, e)
					if v != res.Space {
						t.Fatal(v)
					}
				}
				checkPending()
				_, e = s.db.Exec("UPDATE document SET deleted=1,revision=revision+1 WHERE id=?", gap.Ref.ID)
				must(t, e)
				_, e = s.db.Exec("DELETE FROM index_job WHERE object=?", gap.Ref.ID)
				must(t, e)
				checkPending()
			} else {
				check("live")
			}
			must(t, s.db.Close())
			s = open()
			check("reopened")
		})
	}
}
