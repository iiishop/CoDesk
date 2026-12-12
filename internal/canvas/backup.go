package canvas

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"

	"github.com/iiishop/CoDesk/internal/store"
)

// CopyReferenced runs under the updater's exclusive workspace guard. The
// closed database copy pins both live and undo/redo originals for rollback.
// Never move a backup out from under a partially completed restore.
func CopyReferenced(ctx context.Context, snapshot, from, to string) (err error) {
	db, err := store.OpenSnapshot(snapshot)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, db.Close()) }()
	var exists bool
	if err = db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='asset_ref')").Scan(&exists); err != nil || !exists {
		return err
	}
	rows, err := db.QueryContext(ctx, "SELECT DISTINCT hash FROM asset_ref")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	src, dst := filepath.Join(from, "canvas"), filepath.Join(to, "canvas")
	for rows.Next() {
		var hash string
		if err = rows.Scan(&hash); err != nil {
			return err
		}
		if !hashKey.MatchString(hash) {
			return invalid
		}
		if err = directory(src); err != nil {
			return err
		}
		if err = directory(dst); err != nil {
			return err
		}
		data, err := readFile(filepath.Join(src, hash))
		if err != nil {
			return err
		}
		if digest(data) != hash {
			return fmt.Errorf("corrupt canvas image %s", hash)
		}
		if err = atomicFile(filepath.Join(dst, hash), data); err != nil {
			return err
		}
	}
	return rows.Err()
}
