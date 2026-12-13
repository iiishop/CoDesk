package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/iiishop/CoDesk/internal/pi"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestEmbedding(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	_, e = s.Archive(ImportFile{Operation: "one", Name: "a.txt", Folder: "root", Data: []byte("入职风险")})
	must(t, e)
	hits, e := s.Recall("风险")
	must(t, e)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Input []string
			Model string
		}
		if r.URL.Path != "/embeddings" || r.Header.Get("Authorization") != "Bearer fixture" || json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Input) != 2 || req.Input[0] != "入职风险" || req.Input[1] != "风险" || req.Model != "embed" {
			t.Error("request")
		}
		fmt.Fprint(w, `{"data":[{"index":1,"embedding":[1,0]},{"index":0,"embedding":[1,0]}]}`)
	}))
	defer api.Close()
	q := EmbedRequest{Confirmed: true, BaseURL: api.URL, Model: "embed", Version: "1", Budget: 500, Query: "风险", Chunks: []string{hits[0].ID}}
	out, e := a.legacyEmbed(q)
	must(t, e)
	if out.Mode != "keyword" || len(out.Hits) != 1 {
		t.Fatal(out)
	}
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", Model: "chat", BaseURL: api.URL, APIKey: "fixture"})
	must(t, e)
	out, e = a.legacyEmbed(q)
	must(t, e)
	if out.Mode != "hybrid" || out.Space == "" || len(out.Hits) != 1 || out.Hits[0].Score != 2.0/61 {
		t.Fatal(out)
	}
	for _, d := range []int{2, 3} {
		v := make([]float32, d)
		v[0] = 1
		b, e := unit(v)
		must(t, e)
		var r []ranked
		must(t, s.readRecall(func(read *recallRead) error {
			var err error
			r, err = read.scanVectors("other", b, 100, "")
			return err
		}))
		if len(r) != 0 {
			t.Fatal("cross space")
		}
	}
}
func BenchmarkScan10K(b *testing.B) {
	v := make([]float32, 384)
	v[0] = 1
	q, e := unit(v)
	if e != nil {
		b.Fatal(e)
	}
	vs := make([][]byte, 10000)
	for i := range vs {
		vs[i] = append([]byte(nil), q...)
	}
	for b.Loop() {
		var total float64
		for _, v := range vs {
			total += cosine(q, v)
		}
		if total != 10000 {
			b.Fatal(total)
		}
	}
}

func TestRevokedEmbeddingRetry(t *testing.T) {
	s := testWorkspace(t)
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
	must(t, e)
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			_, e := a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: "http://127.0.0.1", Model: "other", ClearKey: true})
			if e != nil {
				t.Error(e)
			}
			w.WriteHeader(429)
			return
		}
		w.WriteHeader(403)
	}))
	defer api.Close()
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "chat", APIKey: "fixture"})
	must(t, e)
	_, e = a.legacyEmbed(EmbedRequest{Confirmed: true, BaseURL: api.URL, Model: "embed", Version: "1", Budget: 500, Query: "风险"})
	if calls.Load() != 1 || !errors.Is(e, ErrConflict) {
		t.Fatal("request after revocation", calls.Load(), e)
	}
}

func budgetChunks(t *testing.T, s *Service) []string {
	t.Helper()
	r, e := s.Archive(ImportFile{Operation: "long", Name: "long.txt", Folder: "root", Data: []byte(strings.Repeat("abcd", 4000))})
	must(t, e)
	chunks, e := s.ListChunks(r.Ref.ID, 0)
	must(t, e)
	var ids []string
	size := 0
	for _, c := range chunks {
		ids = append(ids, c.ID)
		size += len(c.Body)
	}
	if len(ids) != 32 || size != 12800 {
		t.Fatalf("fixture: %d chunks, %d bytes", len(ids), size)
	}
	return ids
}

func TestEmbeddingBudgetAndAvailability(t *testing.T) {
	for _, tc := range []struct {
		name           string
		budget, status int
		calls          int32
		mode           string
	}{
		{"before-send", 12799, 200, 0, "keyword_budget_exceeded"},
		{"retry-429", 20000, 429, 1, "keyword_budget_exceeded"},
		{"offline", 12800, 0, 0, "keyword_provider_unavailable"},
		{"endpoint", 12800, 404, 1, "keyword_provider_unavailable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := testWorkspace(t)
			ids := budgetChunks(t, s)
			var calls atomic.Int32
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				var q struct {
					Input []string
					Model string
				}
				if r.Method != "POST" || r.URL.Path != "/embeddings" || json.NewDecoder(r.Body).Decode(&q) != nil || q.Model != "embed" || len(q.Input) != 32 || len(strings.Join(q.Input, "")) != 12800 {
					t.Error("invalid embedding request")
				}
				w.WriteHeader(tc.status)
			}))
			defer api.Close()
			if tc.status == 0 {
				api.Close()
			}
			a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return nil })
			must(t, e)
			_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "chat", APIKey: "fixture"})
			must(t, e)
			out, e := a.legacyEmbed(EmbedRequest{Confirmed: true, BaseURL: api.URL, Model: "embed", Version: "1", Budget: tc.budget, Chunks: ids})
			must(t, e)
			if out.Mode != tc.mode || calls.Load() != tc.calls || out.Space != "" {
				t.Fatalf("mode=%s calls=%d space=%s", out.Mode, calls.Load(), out.Space)
			}
			var n int
			must(t, s.db.QueryRow("SELECT count(*) FROM embedding").Scan(&n))
			if n != 0 {
				t.Fatal("unexpected vectors", n)
			}
		})
	}
}
