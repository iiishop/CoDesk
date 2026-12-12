package workspace

import (
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"github.com/iiishop/CoDesk/internal/store"
	"maps"
	"math"
	"sort"
	"strings"
	"unicode/utf8"
)

type Citation struct {
	ID        string  `json:"chunkId"`
	Doc       string  `json:"doc"`
	Rev       int64   `json:"rev"`
	Section   string  `json:"section"`
	Start     int     `json:"start"`
	End       int     `json:"end"`
	QuoteHash string  `json:"quoteHash"`
	Body      string  `json:"body"`
	Score     float64 `json:"score"`
}

const columns = "c.id,c.doc,c.rev,c.section,c.start,c.end,c.quote_hash,c.body"

func readCitation(row scanner) (c Citation, e error) {
	e = row.Scan(&c.ID, &c.Doc, &c.Rev, &c.Section, &c.Start, &c.End, &c.QuoteHash, &c.Body)
	if e == nil && (c.End-c.Start != len(c.Body) || sum([]byte(c.Body)) != c.QuoteHash) {
		e = errors.New("citation mismatch")
	}
	return
}
func (s *Service) Source(id string) (c Citation, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		if strings.HasPrefix(id, "chat:") {
			c, err = messageCitation(tx, id)
			return err
		}
		c, err = readCitation(tx.QueryRow("SELECT "+columns+" FROM current_chunk c WHERE c.id=?", id))
		return err
	})
	return
}

type vectorCache struct {
	space string
	size  int
	data  map[string][]byte
}

func unit(v []float32) ([]byte, error) {
	var n float64
	for _, x := range v {
		n += float64(x) * float64(x)
	}
	if len(v) > 8192 || n == 0 || math.IsInf(n, 0) || math.IsNaN(n) {
		return nil, errors.New("invalid embedding")
	}
	n = math.Sqrt(n)
	b := make([]byte, 4*len(v))
	for i, x := range v {
		binary.LittleEndian.PutUint32(b[i*4:], math.Float32bits(float32(float64(x)/n)))
	}
	return b, nil
}
func cosine(a, b []byte) float64 {
	var score float64
	for i := 0; i < len(a); i += 4 {
		score += float64(math.Float32frombits(binary.LittleEndian.Uint32(a[i:]))) * float64(math.Float32frombits(binary.LittleEndian.Uint32(b[i:])))
	}
	return score
}

type ranked struct {
	id    string
	score float64
}

func order(r []ranked) {
	sort.Slice(r, func(i, j int) bool {
		if r[i].score == r[j].score {
			return r[i].id < r[j].id
		}
		return r[i].score > r[j].score
	})
}

// A scan can only stage cache misses. Only readRecall publishes them,
// after a fresh read transaction succeeds. Embeddings are immutable per
// (space, input hash), and membership always comes from current_chunk.
type recallRead struct {
	tx      *sql.Tx
	cached  vectorCache
	pending vectorCache
}

func (s *Service) readRecall(run func(*recallRead) error) (err error) {
	if s.db == nil {
		return errors.New("workspace storage is unavailable")
	}
	tx, err := s.db.BeginTx(s.ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	defer store.ReportRollback(tx, &err)
	// Commit releases the single DB connection before cache publication.
	// Keep the next reader from taking its snapshot in that gap.
	s.vectorMu.Lock()
	defer s.vectorMu.Unlock()
	r := recallRead{tx: tx, cached: s.vectors}
	if err = run(&r); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if r.pending.data != nil {
		if s.vectors.data == nil || s.vectors.space != r.pending.space {
			s.vectors = r.pending
		} else {
			maps.Copy(s.vectors.data, r.pending.data)
			s.vectors.size += r.pending.size
		}
	}
	return nil
}

func (r *recallRead) scanVectors(space string, query []byte, h int64, exclude string) (out []ranked, err error) {
	cache := r.cached
	if cache.space != space {
		cache = vectorCache{}
	}
	if r.pending.data == nil || r.pending.space != space {
		r.pending = vectorCache{space: space, data: make(map[string][]byte)}
	}
	rows, e := r.tx.Query(`SELECT c.id,c.quote_hash,e.vector FROM current_chunk c JOIN embedding e ON e.input_hash=c.quote_hash WHERE e.space_id=? AND c.seq<=? AND c.doc<>?`, space, h, exclude)
	if e != nil {
		return nil, e
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		var id, hash string
		var blob sql.RawBytes
		if e = rows.Scan(&id, &hash, &blob); e != nil {
			return nil, e
		}
		if len(blob) != len(query) {
			return nil, errors.New("embedding space mismatch")
		}
		v := cache.data[hash]
		if v == nil {
			v = r.pending.data[hash]
		}
		if v == nil {
			v = blob
			if cache.size+r.pending.size+len(v)+192 <= 256<<20 {
				v = append([]byte(nil), blob...)
				r.pending.data[hash] = v
				r.pending.size += len(v) + 192
			}
		}
		score := cosine(query, v)
		if math.IsNaN(score) || math.IsInf(score, 0) {
			return nil, errors.New("corrupt vector")
		}
		out = append(out, ranked{id, score})
	}
	order(out)
	return out, rows.Err()
}
func (s *Service) Recall(q string) (hits []Citation, err error) {
	err = s.readRecall(func(r *recallRead) error { hits, _, err = r.recall(q, math.MaxInt64, "", "", nil); return err })
	return
}
func (r *recallRead) recall(q string, h int64, exclude, space string, query []byte) ([]Citation, bool, error) {
	tx := r.tx
	q = strings.TrimSpace(q)
	if q == "" || len(q) > 600 || !utf8.ValidString(q) || strings.ContainsRune(q, 0) {
		return nil, false, errors.New("invalid recall")
	}
	scores := map[string]float64{}
	add := func(id string, rank int) { scores[id] += 1 / float64(60+rank) }
	table := "chunk_fts"
	phrase := `"` + strings.ReplaceAll(q, `"`, `""`) + `"`
	if pairs := store.HanPairs(q); pairs != "" && (utf8.RuneCountInString(q) == 2 || exclude != "") {
		table = "chunk_pair"
		phrase = strings.Join(strings.Fields(pairs), " OR ")
	}
	rows, err := tx.Query("SELECT c.id FROM "+table+" f JOIN current_chunk c ON c.seq=f.rowid WHERE "+table+" MATCH ? AND c.seq<=? AND c.doc<>? ORDER BY rank,c.id LIMIT 128", phrase, h, exclude)
	if err != nil {
		return nil, false, err
	}
	ids, err := collect(rows, func(r *sql.Rows) (id string, e error) { e = r.Scan(&id); return })
	if err != nil {
		return nil, false, err
	}
	for i, id := range ids {
		add(id, i+1)
	}
	if len(query) > 0 {
		vectors, e := r.scanVectors(space, query, h, exclude)
		if e != nil {
			return nil, false, e
		}
		for i, v := range vectors {
			add(v.id, i+1)
		}
	}
	var rankedIDs []ranked
	for id, v := range scores {
		rankedIDs = append(rankedIDs, ranked{id, v})
	}
	order(rankedIDs)
	out := []Citation{}
	count := map[string]int{}
	for _, v := range rankedIDs {
		c, e := readCitation(tx.QueryRow("SELECT "+columns+" FROM current_chunk c WHERE c.id=?", v.id))
		if e != nil {
			return nil, false, e
		}
		if count[c.Doc] >= 2 {
			continue
		}
		count[c.Doc]++
		c.Score = v.score
		out = append(out, c)
		if len(out) == 8 {
			break
		}
	}
	return out, len(scores) > len(out), nil
}

type EvidenceWindow struct {
	Watermark int64      `json:"watermark"`
	New       Citation   `json:"new"`
	History   []Citation `json:"history"`
	Facts     []string   `json:"facts"`
	Coverage  string     `json:"coverage"`
	Truncated bool       `json:"truncated"`
}

func (s *Service) Window(id string) (w EvidenceWindow, err error) {
	err = s.readRecall(func(r *recallRead) error {
		tx := r.tx
		c, e := readCitation(tx.QueryRow("SELECT "+columns+" FROM current_chunk c WHERE c.id=?", id))
		if e != nil {
			return e
		}
		w.New = c
		w.Coverage = "仅当前可用的历史片段，未召回不代表不存在"
		if e = tx.QueryRow("SELECT watermark FROM revision WHERE doc=? AND rev=?", c.Doc, c.Rev).Scan(&w.Watermark); e != nil {
			return e
		}
		var space string
		var vector []byte
		e = tx.QueryRow("SELECT space_id,vector FROM embedding WHERE input_hash=? AND space_id=(SELECT value FROM settings WHERE key='embedding.active')", c.QuoteHash).Scan(&space, &vector)
		if e != nil && !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		w.History, w.Truncated, e = r.recall(c.Body, w.Watermark, c.Doc, space, vector)
		if e != nil {
			return e
		}
		rows, e := tx.Query(`SELECT summary FROM (
 SELECT 'entity '||id||' '||name summary,name term FROM entity WHERE deleted=0 AND redirect_to IS NULL
 UNION ALL SELECT 'work_item '||id||' '||title,title FROM work_item WHERE deleted=0
 UNION ALL SELECT a.name||' '||c.predicate||' '||b.name,a.name FROM claim c JOIN entity a ON c.subject_id=a.id JOIN entity b ON b.id=c.object_id WHERE c.deleted=0 AND c.status='confirmed' AND a.deleted=0 AND b.deleted=0)
 WHERE instr(?,term)>0 ORDER BY summary LIMIT 17`, c.Body)
		if e != nil {
			return e
		}
		w.Facts, e = collect(rows, func(r *sql.Rows) (v string, e error) { e = r.Scan(&v); return })
		if e != nil {
			return e
		}
		// Budget by serialized bytes, reserving 1200 tokens for instructions and 592 for output.
		for {
			b, e := json.Marshal(w)
			if e != nil {
				return e
			}
			if len(b) <= 8192-1200-592 && len(w.Facts) <= 16 {
				return nil
			}
			w.Truncated = true
			if len(w.Facts) > 0 {
				w.Facts = w.Facts[:len(w.Facts)-1]
			} else if len(w.History) > 0 {
				w.History = w.History[:len(w.History)-1]
			} else {
				return errors.New("new evidence exceeds window")
			}
		}
	})
	return
}
