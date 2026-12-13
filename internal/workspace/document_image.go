package workspace

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

var documentImagePath = regexp.MustCompile(`^assets/([a-f0-9]{64})\.(png|jpe?g|webp)$`)

// ReadDocumentImage resolves a Markdown asset identifier, never a filesystem path.
func (s *Service) ReadDocumentImage(path string) (string, error) {
	parts := documentImagePath.FindStringSubmatch(path)
	if parts == nil {
		return "", ErrNotFound
	}
	hash, format := parts[1], parts[2]
	if format == "jpg" {
		format = "jpeg"
	}
	root, err := s.objectRoot()
	if err != nil {
		return "", err
	}

	// A published blob may be orphaned after a failed import. Require a live
	// revision both before reading and after the isolated decoder returns.
	activeSize := func() (int64, error) {
		var size int64
		err := s.db.QueryRowContext(s.ctx, `SELECT b.bytes FROM blob b
   JOIN revision r ON r.hash=b.hash
   JOIN document d ON d.id=r.doc AND d.revision=r.rev
   WHERE b.hash=? AND b.state='ready' AND d.deleted=0
   AND (lower(r.source) LIKE '%.' || ? OR (?='jpeg' AND lower(r.source) LIKE '%.jpg'))
   LIMIT 1`, hash, format, format).Scan(&size)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, ErrNotFound
		}
		return size, err
	}
	size, err := activeSize()
	if err != nil {
		return "", err
	}
	if size <= 0 || size > 32<<20 {
		return "", ErrNotFound
	}
	raw, err := readImageObject(root, hash, size)
	if err != nil {
		return "", err
	}
	if _, _, err = extract(s.ctx, "."+format, raw); err != nil {
		return "", err
	}
	url := "data:image/" + format + ";base64," + base64.StdEncoding.EncodeToString(raw)
	current, err := activeSize()
	if err != nil {
		return "", err
	}
	if current != size {
		return "", ErrConflict
	}
	return url, nil
}

func readImageObject(objects, hash string, size int64) (data []byte, err error) {
	root, err := os.OpenRoot(filepath.Dir(objects))
	if err != nil {
		return nil, ErrNotFound
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	dir := filepath.Base(objects)
	shard := filepath.Join(dir, hash[:2])
	for _, name := range []string{dir, shard} {
		info, e := root.Lstat(name)
		if e != nil || !info.IsDir() {
			return nil, ErrNotFound
		}
	}
	name := filepath.Join(shard, hash)
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() != size {
		return nil, ErrNotFound
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, ErrNotFound
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, ErrNotFound
	}
	data, err = io.ReadAll(io.LimitReader(f, size+1))
	if err != nil || int64(len(data)) != size || sum(data) != hash {
		return nil, ErrNotFound
	}
	return data, nil
}
