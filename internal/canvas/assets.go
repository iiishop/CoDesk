package canvas

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	maxBytes  = 32 << 20
	maxChunk  = 1 << 20
	maxPixels = 16 << 20
)

var hashKey = regexp.MustCompile("^[0-9a-f]{64}$")
var missing = errors.New("canvas_image_missing")

func digest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func decode(data []byte) (Asset, []byte, error) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || format != "png" && format != "jpeg" || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 8192 || cfg.Height > 8192 || cfg.Width*cfg.Height > maxPixels {
		return Asset{}, nil, errors.New("expected PNG or JPEG within canvas image budget")
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return Asset{}, nil, err
	}
	w, h := cfg.Width, cfg.Height
	factor := (max(w, h) + 511) / 512
	thumb := image.NewNRGBA(image.Rect(0, 0, (w+factor-1)/factor, (h+factor-1)/factor))
	for y := range thumb.Bounds().Dy() {
		for x := range thumb.Bounds().Dx() {
			thumb.Set(x, y, img.At(x*factor, y*factor))
		}
	}
	var buf bytes.Buffer
	if err = png.Encode(&buf, thumb); err != nil {
		return Asset{}, nil, err
	}
	return Asset{digest(data), "image/" + format, w, h, len(data)}, buf.Bytes(), nil
}

func remove(path string) error {
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func atomicFile(path string, data []byte) (err error) {
	f, err := os.CreateTemp(filepath.Dir(path), ".upload-")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, remove(f.Name()))
		}
	}()
	_, err = f.Write(data)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func readFile(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxBytes {
		return nil, invalid
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	b, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	return b, errors.Join(err, f.Close())
}

// One bounded stream per desktop. Offset zero starts over, including after cancellation.
func (s *Service) Upload(id string, offset, total int, data string) (Asset, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !key.MatchString(id) || total < 1 || total > maxBytes || len(data) > base64.StdEncoding.EncodedLen(maxChunk) {
		return Asset{}, invalid
	}
	chunk, err := base64.StdEncoding.Strict().DecodeString(data)
	if err != nil || len(chunk) < 1 || len(chunk) > maxChunk || offset < 0 || offset > total-len(chunk) {
		return Asset{}, invalid
	}
	if offset == 0 {
		s.uploadID = id
		s.total = total
		s.data = nil
	}
	if s.uploadID != id || s.total != total || len(s.data) != offset {
		return Asset{}, invalid
	}
	s.data = append(s.data, chunk...)
	if len(s.data) < total {
		return Asset{}, nil
	}
	raw := s.data
	s.data = nil
	s.uploadID = ""
	a, thumb, err := decode(raw)
	if err != nil {
		return Asset{}, err
	}
	err = s.transaction(func(tx *sql.Tx) error {
		// Reserve the SQLite writer before publishing files or racing another process's GC.
		_, err := tx.Exec(`INSERT INTO asset VALUES(?,?,?,?,?,'ready',unixepoch()+86400,0)
 ON CONFLICT(hash) DO UPDATE SET snapshot_only=0,mime=excluded.mime,w=excluded.w,h=excluded.h,bytes=excluded.bytes,state='ready',
 collect_after=CASE WHEN asset.collect_after IS NOT NULL THEN unixepoch()+86400 END`, a.Hash, a.Mime, a.W, a.H, a.Bytes)
		if err != nil {
			return err
		}
		path := filepath.Join(s.root, a.Hash)
		old, err := readFile(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if !bytes.Equal(old, raw) {
			if err = atomicFile(path, raw); err != nil {
				return err
			}
		}
		return atomicFile(path+".thumb", thumb)
	})
	if err != nil {
		return Asset{}, err
	}
	return a, nil
}

func (s *Service) ReadImage(canvasID, elementID string, original bool) (result string, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	err = s.transaction(func(tx *sql.Tx) error {
		var raw []byte
		if err := tx.QueryRow("SELECT body FROM canvas_element WHERE canvas_id=? AND id=?", canvasID, elementID).Scan(&raw); err != nil {
			return err
		}
		var e Element
		if err := json.Unmarshal(raw, &e); err != nil {
			return err
		}
		if err := inspect(tx, &e); err != nil {
			return err
		}
		if e.Hidden || e.Missing || !hashKey.MatchString(e.Hash) {
			return missing
		}
		path := filepath.Join(s.root, e.Hash)
		mime := "image/png"
		var data []byte
		if !original {
			preview, err := readFile(path + ".thumb")
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			if cfg, err := png.DecodeConfig(bytes.NewReader(preview)); err == nil && cfg.Width <= 512 && cfg.Height <= 512 {
				if _, err = png.Decode(bytes.NewReader(preview)); err == nil {
					data = preview
				}
			}
		}
		if data == nil {
			b, err := readFile(path)
			if err != nil {
				return err
			}
			if digest(b) != e.Hash {
				return missing
			}
			if original {
				if err = tx.QueryRow("SELECT mime FROM asset WHERE hash=?", e.Hash).Scan(&mime); err != nil {
					return err
				}
				data = b
			} else {
				_, data, err = decode(b)
				if err != nil {
					return err
				}
				if err = atomicFile(path+".thumb", data); err != nil {
					return err
				}
			}
		}
		result = "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)
		return nil
	})
	return
}

func directory(path string) error {
	if err := os.MkdirAll(path, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("canvas directory redirected")
	}
	return nil
}

// Both GC and import hold SQLite's writer reservation through all file mutations.
// Interrupted publication leaves only unreferenced files. Interrupted collection
// leaves a queued row whose already-removed file is safe to retry.
func (s *Service) reconcile(tx *sql.Tx) error {
	if err := directory(s.root); err != nil {
		return err
	}
	if _, err := tx.Exec("UPDATE asset SET state='missing'"); err != nil {
		return err
	}
	entries, err := os.ReadDir(s.root)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		path := filepath.Join(s.root, name)
		if !entry.Type().IsRegular() {
			return fmt.Errorf("unexpected canvas directory entry %q", name)
		}
		if strings.HasPrefix(name, ".upload-") {
			if err = remove(path); err != nil {
				return err
			}
			continue
		}
		hash := strings.TrimSuffix(name, ".thumb")
		if !hashKey.MatchString(hash) {
			continue
		}
		if _, err = tx.Exec("INSERT OR IGNORE INTO asset VALUES(?,'',0,0,0,'missing',unixepoch()+86400,1)", hash); err != nil {
			return err
		}
		if name != hash {
			continue
		}
		b, err := readFile(path)
		if err != nil {
			return err
		}
		if digest(b) == hash {
			if _, err = tx.Exec("UPDATE asset SET state='ready' WHERE hash=? AND bytes=? AND mime IN ('image/png','image/jpeg')", hash, len(b)); err != nil {
				return err
			}
		}
	}
	return s.collect(tx)
}

func (s *Service) collect(tx *sql.Tx) (err error) {
	rows, err := tx.Query("DELETE FROM asset WHERE collect_after<=unixepoch() AND NOT EXISTS(SELECT 1 FROM asset_ref WHERE asset_ref.hash=asset.hash) RETURNING hash")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		var hash string
		if err = rows.Scan(&hash); err != nil {
			return err
		}
		if !hashKey.MatchString(hash) {
			return invalid
		}
		path := filepath.Join(s.root, hash)
		if err = remove(path + ".thumb"); err != nil {
			return err
		}
		if err = remove(path); err != nil {
			return err
		}
	}
	return rows.Err()
}
