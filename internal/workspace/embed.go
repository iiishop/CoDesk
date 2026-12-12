package workspace

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/store"
	"io"
	"net/http"
	"strconv"
	"time"
)

type EmbedRequest struct {
	Confirmed bool     `json:"confirmed"`
	BaseURL   string   `json:"baseUrl"`
	Model     string   `json:"model"`
	Version   string   `json:"version"`
	Budget    int      `json:"budget"`
	Chunks    []string `json:"chunks"`
	Query     string   `json:"query"`
}
type Retrieval struct {
	Mode  string     `json:"mode"`
	Space string     `json:"space"`
	Hits  []Citation `json:"hits"`
}

func fetchVectors(ctx context.Context, req EmbedRequest, key string, input []string, authorize func() error) ([][]byte, error) {
	payload, e := json.Marshal(map[string]any{"model": req.Model, "encoding_format": "float", "input": input})
	if e != nil {
		return nil, e
	}
	client := http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var used int
	for attempt := 0; attempt < 4; attempt++ {
		for _, text := range input {
			used += len(text)
		}
		if used > req.Budget {
			return nil, errors.New("embedding budget exceeded")
		}
		r, e := http.NewRequestWithContext(ctx, http.MethodPost, req.BaseURL+"/embeddings", bytes.NewReader(payload))
		if e != nil {
			return nil, e
		}
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+key)
		if e = authorize(); e != nil {
			return nil, e
		}
		resp, e := client.Do(r)
		if e != nil {
			return nil, errors.New("embedding delivery unknown")
		}
		raw, e := io.ReadAll(io.LimitReader(resp.Body, 8<<20+1))
		if e = errors.Join(e, resp.Body.Close()); e != nil {
			return nil, e
		}
		if resp.StatusCode == 429 || resp.StatusCode >= 500 {
			if attempt == 3 {
				break
			}
			delay := time.Second << attempt
			if retry := resp.Header.Get("Retry-After"); retry != "" {
				n, e := strconv.Atoi(retry)
				if e != nil || n > 30 || n < 0 {
					return nil, errors.New("provider requested pause")
				}
				delay = max(delay, time.Duration(n)*time.Second)
			}
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(delay):
			}
			continue
		}
		var result struct {
			Data []struct {
				Index     *int
				Embedding []float32
			}
		}
		if resp.StatusCode != 200 || len(raw) > 8<<20 || json.Unmarshal(raw, &result) != nil || len(result.Data) != len(input) {
			return nil, errors.New("embedding response invalid")
		}
		out := make([][]byte, len(input))
		for _, d := range result.Data {
			if d.Index == nil || *d.Index < 0 || *d.Index >= len(out) || out[*d.Index] != nil || len(d.Embedding) != len(result.Data[0].Embedding) {
				return nil, errors.New("embedding indices or dimensions invalid")
			}
			out[*d.Index], e = unit(d.Embedding)
			if e != nil {
				return nil, e
			}
		}
		return out, nil
	}
	return nil, errors.New("embedding service busy")
}

// Embed authorizes one bounded batch only. Never infer consent from a chat credential.
func (a *Agent) Embed(req EmbedRequest) (out Retrieval, err error) {
	if len(req.Chunks) > 32 || len(req.Chunks) == 32 && req.Query != "" || len(req.Query) > 600 || len(req.Chunks) == 0 && req.Query == "" {
		return out, errors.New("invalid embedding scope")
	}
	out.Mode = "keyword"
	if req.Query != "" {
		out.Hits, err = a.s.Recall(req.Query)
		if err != nil {
			return out, err
		}
	}
	if !req.Confirmed {
		return out, nil
	}
	if !required(req.Model, 256) || !required(req.Version, 128) || req.Budget <= 0 || req.Budget > 65536 {
		return out, errors.New("invalid embedding authorization")
	}
	if !a.embedding.TryLock() {
		return out, store.ErrBusy
	}
	defer a.embedding.Unlock()
	ctx := a.s.ctx
	opts, has, target, e := a.config.Target(ctx)
	if e != nil {
		return out, e
	}
	if !has {
		return out, nil
	}
	if opts.BaseURL != req.BaseURL {
		return out, ErrConflict
	}
	cfg, e := a.config.Resolve(ctx, modelconfig.Options{}, "")
	if e != nil {
		return out, e
	}
	var inputs []string
	var chunks []Citation
	for _, id := range req.Chunks {
		c, e := a.s.Source(id)
		if e != nil {
			return out, e
		}
		inputs = append(inputs, c.Body)
		chunks = append(chunks, c)
	}
	if req.Query != "" {
		inputs = append(inputs, req.Query)
	}
	_, _, current, e := a.config.Target(ctx)
	if e != nil || current != target {
		return out, ErrConflict
	}
	if wait := time.Until(a.nextEmbed); wait > 0 {
		return out, store.ErrBusy
	}
	a.nextEmbed = time.Now().Add(time.Second)
	authorize := func() error {
		return a.s.transaction(func(tx *sql.Tx) error {
			_, has, current, e := modelconfig.TargetTx(tx)
			if e != nil {
				return e
			}
			if !has || current != target {
				return ErrConflict
			}
			for _, c := range chunks {
				var hash string
				if e = tx.QueryRow("SELECT quote_hash FROM current_chunk WHERE id=?", c.ID).Scan(&hash); e != nil || hash != c.QuoteHash {
					return ErrConflict
				}
			}
			return nil
		})
	}
	vectors, e := fetchVectors(ctx, req, cfg.APIKey, inputs, authorize)
	if errors.Is(e, ErrConflict) {
		return out, e
	}
	if e != nil {
		out.Mode = "keyword_provider_unavailable"
		return out, nil
	}
	identity, e := json.Marshal([]any{req.BaseURL, req.Model, req.Version, len(vectors[0]) / 4, "raw-v1", "l2", "cosine"})
	if e != nil {
		return out, e
	}
	space := sum(identity)
	err = a.s.transaction(func(tx *sql.Tx) error {
		_, _, latest, e := modelconfig.TargetTx(tx)
		if e != nil {
			return e
		}
		if latest != target {
			return ErrConflict
		}
		for i, c := range chunks {
			var hash string
			if e = tx.QueryRow("SELECT quote_hash FROM current_chunk WHERE id=?", c.ID).Scan(&hash); e != nil || hash != c.QuoteHash {
				return ErrConflict
			}
			if _, e = tx.Exec("INSERT OR IGNORE INTO embedding VALUES(?,?,?)", space, hash, vectors[i]); e != nil {
				return e
			}
			if _, e = tx.Exec("DELETE FROM index_job WHERE object=? AND rev=? AND chunk_hash=?", c.Doc, c.Rev, hash); e != nil {
				return e
			}
		}
		if len(chunks) > 0 {
			if e = store.SetSetting(ctx, tx, "embedding.active", space); e != nil {
				return e
			}
		}
		if req.Query != "" {
			out.Hits, _, e = a.s.recall(tx, req.Query, 1<<63-1, "", space, vectors[len(vectors)-1])
			if e != nil {
				return e
			}
		}
		return nil
	})
	if err == nil {
		out.Mode = "hybrid"
		out.Space = space
	}
	return
}
