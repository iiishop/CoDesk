package workspace

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/iiishop/CoDesk/internal/store"
)

type ImportFile struct {
	Operation string `json:"operationId"`
	Folder    string `json:"folder"`
	Name      string `json:"name"`
	Data      []byte `json:"data"`
	Base      Ref    `json:"base"`
}
type Receipt struct {
	Ref       Ref    `json:"ref"`
	Hash      string `json:"hash"`
	State     string `json:"state"`
	Entry     string `json:"entry"`
	Watermark int64  `json:"watermark"`
}

func sum(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }
func logical(name string) bool {
	return required(name, 255) && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00\r\n")
}
func (s *Service) Folder(id, parent, name string, rev int64) (string, error) {
	if !logical(name) || parent == "" {
		return "", errors.New("invalid folder")
	}
	err := s.transaction(func(tx *sql.Tx) error {
		if id == "" && rev == 0 {
			id = rand.Text()
			_, e := tx.Exec("INSERT INTO folder(id,parent,name) VALUES(?,?,?)", id, parent, name)
			return e
		}
		return tx.QueryRow("UPDATE folder SET parent=?,name=?,rev=rev+1 WHERE id=? AND rev=? RETURNING id", parent, name, id, rev).Scan(&id)
	})
	return id, err
}
func (s *Service) MoveEntry(id, folder, alias string, rev int64) error {
	if !logical(alias) {
		return errors.New("invalid entry")
	}
	return s.transaction(func(tx *sql.Tx) error {
		return moveEntry(tx, id, folder, alias, rev)
	})
}

func moveEntry(tx *sql.Tx, id, folder, alias string, rev int64) error {
	err := tx.QueryRow(`UPDATE entry SET folder=?1,alias=?2,rev=rev+1
 WHERE id=?3 AND rev=?4 AND EXISTS(SELECT 1 FROM folder WHERE id=?1)
 AND NOT EXISTS(SELECT 1 FROM entry WHERE folder=?1 AND alias=?2 AND id<>?3)
 RETURNING id`, folder, alias, id, rev).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrConflict
	}
	return err
}

func (s *Service) objectRoot() (string, error) {
	if s.db == nil {
		return "", errors.New("archive unavailable")
	}
	var seq int
	var name, path string
	if err := s.db.QueryRow("PRAGMA database_list").Scan(&seq, &name, &path); err != nil {
		return "", err
	}
	if path == "" {
		return "", errors.New("file workspace required")
	}
	return filepath.Join(filepath.Dir(path), "objects"), nil
}

const maxOriginal = 100 << 20

func verifyFile(path, hash string, n int64) (err error) {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != n {
		return errors.New("object length or type mismatch")
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	h := sha256.New()
	if _, err = io.Copy(h, io.LimitReader(f, maxOriginal+1)); err != nil {
		return err
	}
	if fmt.Sprintf("%x", h.Sum(nil)) != hash {
		return errors.New("object digest mismatch")
	}
	return nil
}
func publish(root string, input io.Reader) (string, error) {
	var created string
	return publishObject(root, input, &created)
}

// Record ownership immediately after linking, even if syncing or cleanup fails.
func publishObject(root string, input io.Reader, created *string) (hash string, err error) {
	if err = os.MkdirAll(root, 0700); err != nil {
		return "", err
	}
	f, err := os.CreateTemp(root, ".incoming-")
	if err != nil {
		return "", err
	}
	defer func() { err = errors.Join(err, os.Remove(f.Name())) }()
	h := sha256.New()
	n, e := io.Copy(io.MultiWriter(f, h), io.LimitReader(input, maxOriginal+1))
	if err = errors.Join(e, f.Sync(), f.Close()); err != nil {
		return "", err
	}
	if n == 0 || n > maxOriginal {
		return "", errors.New("original exceeds limit or is empty")
	}
	hash = fmt.Sprintf("%x", h.Sum(nil))
	dir := filepath.Join(root, hash[:2])
	if err = os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	dest := filepath.Join(dir, hash)
	// Atomic no-replace publication; never overwrite an existing corrupt object.
	if err = os.Link(f.Name(), dest); errors.Is(err, os.ErrExist) {
		return hash, verifyFile(dest, hash, n)
	} else if err != nil {
		return "", err
	}
	*created = dest
	if runtime.GOOS != "windows" {
		d, e := os.Open(dir)
		if e != nil {
			return "", e
		}
		if e = errors.Join(d.Sync(), d.Close()); e != nil {
			return "", e
		}
	}
	return hash, nil
}

type FileOutcome struct {
	Operation string   `json:"operationId"`
	Result    *Receipt `json:"result,omitempty"`
	Error     string   `json:"error,omitempty"`
}

// Each file has an independent receipt. Pin the historical cut before the first
// publication so concurrent arrivals and siblings cannot enter the recall set.
func (s *Service) ArchiveBatch(files []ImportFile) ([]FileOutcome, error) {
	if len(files) == 0 || len(files) > 64 || s.db == nil {
		return nil, errors.New("invalid import batch")
	}
	var total int64
	seen := map[string]bool{}
	for _, f := range files {
		total += int64(len(f.Data))
		if total > maxOriginal {
			return nil, errors.New("本批原件超过 100 MiB，请拆分文件或分批导入")
		}
		if seen[f.Operation] || !required(f.Operation, 128) {
			return nil, errors.New("invalid batch size or operation")
		}
		seen[f.Operation] = true
	}
	result := make([]FileOutcome, 0, len(files))
	err := s.withArchive(func(ctx context.Context, h int64) error {
		for _, f := range files {
			v, err := s.importFile(ctx, f, h)
			o := FileOutcome{Operation: f.Operation}
			if err != nil {
				o.Error = err.Error()
			} else {
				o.Result = &v
			}
			result = append(result, o)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) Archive(in ImportFile) (out Receipt, err error) {
	err = s.withArchive(func(ctx context.Context, h int64) error {
		var e error
		out, e = s.importFile(ctx, in, h)
		return e
	})
	if err != nil {
		return Receipt{}, err
	}
	return
}

// Reserve before waiting on the archive mutex or publishing any blob.
// The final transaction reuses this reservation, including at full capacity.
func (s *Service) withArchive(run func(context.Context, int64) error) error {
	if s.db == nil {
		return errors.New("archive unavailable")
	}
	ctx, release, e := s.db.Admit(s.ctx)
	if e != nil {
		return e
	}
	defer release()
	s.archive.Lock()
	defer s.archive.Unlock()
	var h int64
	if e = s.db.QueryRowContext(ctx, "SELECT coalesce(max(seq),0) FROM chunk").Scan(&h); e != nil {
		return e
	}
	return run(ctx, h)
}

func (s *Service) importFile(ctx context.Context, in ImportFile, watermark int64) (out Receipt, err error) {
	out.Watermark = watermark
	if !logical(in.Name) || !required(in.Operation, 128) || in.Folder == "" {
		return out, errors.New("invalid import")
	}
	if len(in.Data) == 0 {
		return out, errors.New("文件为空，请补充内容后重试")
	}
	if len(in.Data) > maxOriginal {
		return out, errors.New("原件超过 100 MiB，请拆分文件后重试")
	}
	root, err := s.objectRoot()
	if err != nil {
		return out, err
	}
	out.Hash = sum(in.Data)
	data := in.Data
	in.Data = nil
	payload, err := json.Marshal(in)
	if err != nil {
		return out, err
	}
	digest := sum(payload) + out.Hash
	var previous, raw string
	err = s.db.QueryRowContext(ctx, "SELECT digest,result FROM archive_receipt WHERE operation=?", in.Operation).Scan(&previous, &raw)
	if err == nil {
		if previous != digest {
			return out, ErrConflict
		}
		if err = json.Unmarshal([]byte(raw), &out); err != nil {
			return out, err
		}
		var missing bool
		if err = s.db.QueryRowContext(ctx, "SELECT state='missing' FROM blob WHERE hash=?", out.Hash).Scan(&missing); err != nil {
			return out, err
		}
		hash, e := publish(root, bytes.NewReader(data))
		if e != nil {
			return out, e
		}
		if hash != out.Hash {
			return out, ErrConflict
		}
		if missing {
			err = s.documentTransaction(ctx, func(tx *sql.Tx) error {
				_, e := tx.Exec("UPDATE blob SET state='ready',collect_after=NULL WHERE hash=? AND state='missing'", hash)
				return e
			})
		}
		return out, err
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	ext := strings.ToLower(filepath.Ext(in.Name))
	parser := ext + ":1"
	switch ext {
	case ".jpg", ".jpeg", ".png", ".webp":
		parser = ext + ":2"
	}
	var body, state string
	err = s.db.QueryRowContext(ctx, `SELECT d.markdown,r.state FROM revision r JOIN document_revision d ON d.document_id=r.doc AND d.revision=r.rev WHERE r.hash=? AND r.parser_rev=? LIMIT 1`, out.Hash, parser).Scan(&body, &state)
	if errors.Is(err, sql.ErrNoRows) {
		body, state, err = extract(ctx, ext, data)
	}
	if err != nil {
		return out, err
	}
	if len(body) > MaxMarkdown || !utf8.ValidString(body) {
		return out, errors.New("invalid extraction")
	}
	out.State = state
	var created string
	err = s.documentTransaction(ctx, func(tx *sql.Tx) error {
		if _, e := tx.Exec("INSERT INTO blob VALUES(?,?,?,'ready',NULL) ON CONFLICT(hash) DO NOTHING", out.Hash, len(data), ext); e != nil {
			return e
		}
		if in.Base == (Ref{}) {
			e := tx.QueryRow(`SELECT d.id,d.revision,r.watermark,r.state FROM revision r JOIN document d ON d.id=r.doc AND d.revision=r.rev WHERE r.hash=? AND d.deleted=0 AND r.parser_rev=? ORDER BY d.id LIMIT 1`, out.Hash, parser).Scan(&out.Ref.ID, &out.Ref.Revision, &out.Watermark, &out.State)
			if e == nil {
				out.Ref.Kind = "document"
			} else if !errors.Is(e, sql.ErrNoRows) {
				return e
			}
		}
		if out.Ref.ID == "" {
			if in.Base.ID != "" && state != "ready" {
				return errors.New("pending extraction cannot replace current revision")
			}
			d, e := s.saveDocument(tx, DocumentDraft{Ref: in.Base, Title: in.Name, Markdown: body})
			if e != nil {
				return e
			}
			out.Ref = d.Ref
			if _, e = tx.Exec("INSERT INTO revision VALUES(?,?,?,?,?,?,?)", d.Ref.ID, d.Ref.Revision, out.Hash, in.Name, parser, state, out.Watermark); e != nil {
				return e
			}
			if e = indexChunks(tx, d); e != nil {
				return e
			}
		}
		if e := tx.QueryRow(`INSERT INTO entry(id,folder,doc,alias) VALUES(?,?,?,?) ON CONFLICT(folder,alias) DO UPDATE SET doc=excluded.doc WHERE entry.doc=excluded.doc RETURNING id`, rand.Text(), in.Folder, out.Ref.ID, in.Name).Scan(&out.Entry); e != nil {
			if errors.Is(e, sql.ErrNoRows) {
				return errors.New("此目录已有同名文件，请重命名或选择其他目录后重试")
			}
			return e
		}
		if _, e := tx.Exec("UPDATE blob SET state='ready',collect_after=NULL WHERE hash=?", out.Hash); e != nil {
			return e
		}
		result, e := json.Marshal(out)
		if e != nil {
			return e
		}
		if _, e = tx.Exec("INSERT INTO archive_receipt VALUES(?,?,?)", in.Operation, digest, string(result)); e != nil {
			return e
		}
		// Link only after the entry and receipt are valid, before commit.
		_, e = publishObject(root, bytes.NewReader(data), &created)
		return e
	})
	if err != nil && created != "" {
		// A commit error can be ambiguous. Never unlink an existing or
		// referenced object. Recovery handles a crash or inconclusive read.
		var retained bool
		if check := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM blob WHERE hash=?)", out.Hash).Scan(&retained); check != nil {
			return out, errors.Join(err, check)
		}
		if !retained {
			err = errors.Join(err, os.Remove(created))
		}
	}
	return out, err
}

// Use UTF-8 bytes as a conservative token upper bound, never split a rune.
func indexChunks(tx *sql.Tx, d Document) error {
	return sections(d.Markdown, d.Title, func(section string, start, end int) error {
		body := d.Markdown[start:end]
		hash := sum([]byte(body))
		var seq int64
		if err := tx.QueryRow("INSERT INTO chunk(id,doc,rev,section,start,end,quote_hash,body) VALUES(?,?,?,?,?,?,?,?) RETURNING seq", rand.Text(), d.Ref.ID, d.Ref.Revision, section, start, end, hash, body).Scan(&seq); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO chunk_fts(rowid,body) VALUES(?,?)", seq, body); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO chunk_pair(rowid,pairs) VALUES(?,?)", seq, store.HanPairs(body)); err != nil {
			return err
		}
		return nil
	})
}

// RecoverArchive runs before accepting imports. Disk-only objects are assigned
// a fresh grace period. A failed unlink retains the row for the next startup.
func RecoverArchive(s *Service) error {
	s.archive.Lock()
	defer s.archive.Unlock()
	root, e := s.objectRoot()
	if e != nil {
		return e
	}
	now := time.Now().Unix()
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if path == root && os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		name := d.Name()
		if !d.Type().IsRegular() {
			return errors.New("unexpected archive link")
		}
		if strings.HasPrefix(name, ".incoming-") && filepath.Dir(path) == root {
			return os.Remove(path)
		}
		if len(name) != 64 || path != filepath.Join(root, name[:2], name) {
			return errors.New("unexpected archive path")
		}
		info, e := d.Info()
		if e != nil {
			return e
		}
		_, e = s.db.Exec("INSERT OR IGNORE INTO blob VALUES(?,?,'','orphan',?)", name, info.Size(), now+86400)
		return e
	})
	if err != nil {
		return err
	}
	type object struct {
		hash     string
		n        int64
		eligible bool
	}
	rows, err := s.db.Query("SELECT hash,bytes,coalesce(collect_after<=?,0) FROM blob", now)
	if err != nil {
		return err
	}
	objects, err := collect(rows, func(row *sql.Rows) (o object, e error) { e = row.Scan(&o.hash, &o.n, &o.eligible); return })
	if err != nil {
		return err
	}
	var problems error
	var missing []string
	for _, o := range objects {
		if _, e = hex.DecodeString(o.hash); e != nil || len(o.hash) != 64 {
			return errors.New("bad object key")
		}
		path := filepath.Join(root, o.hash[:2], o.hash)
		if o.eligible {
			e = s.transaction(func(tx *sql.Tx) error {
				res, e := tx.Exec("DELETE FROM blob WHERE hash=? AND collect_after<=? AND NOT EXISTS(SELECT 1 FROM revision WHERE hash=?)", o.hash, now, o.hash)
				if e != nil {
					return e
				}
				n, e := res.RowsAffected()
				if e != nil || n == 0 {
					return e
				}
				if e = os.Remove(path); os.IsNotExist(e) {
					return nil
				}
				return e
			})
			problems = errors.Join(problems, e)
		} else if e = verifyFile(path, o.hash, o.n); e != nil {
			missing = append(missing, o.hash)
			problems = errors.Join(problems, e)
		}
	}
	err = s.documentTransaction(s.ctx, func(tx *sql.Tx) error {
		for _, hash := range missing {
			if _, e := tx.Exec("UPDATE blob SET state='missing' WHERE hash=?", hash); e != nil {
				return e
			}
		}
		return nil
	})
	return errors.Join(problems, err)
}
