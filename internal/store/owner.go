package store

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"sync"
)

var ErrBusy = errors.New("OWNER_BUSY")

// WorkspaceHost holds ownership through database close. The single SQLite
// connection serializes transactions. Bound callers waiting for that connection.
type WorkspaceHost struct {
	file      *os.File
	admission chan struct{}
	once      sync.Once
	closeErr  error
}

func acquire(path string) (*WorkspaceHost, error) {
	h := &WorkspaceHost{admission: make(chan struct{}, 64)}
	if path == ":memory:" {
		return h, nil
	}
	for _, name := range []string{path, path + ".owner"} {
		info, e := os.Lstat(name)
		if e != nil && !errors.Is(e, os.ErrNotExist) {
			return nil, e
		}
		if e == nil && !info.Mode().IsRegular() {
			return nil, errors.New("invalid workspace file")
		}
	}
	f, err := os.OpenFile(filepath.Clean(path)+".owner", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = lockOwner(f); err != nil {
		return nil, errors.Join(err, f.Close())
	}
	h.file = f
	return h, nil
}
func (db *DB) Close() error {
	h := db.host
	h.once.Do(func() {
		h.closeErr = db.DB.Close()
		if h.file != nil {
			h.closeErr = errors.Join(h.closeErr, h.file.Close())
		}
	})
	return h.closeErr
}
func (db *DB) Begin() (*sql.Tx, error) { return db.BeginTx(context.Background(), nil) }
func (db *DB) BeginTx(ctx context.Context, o *sql.TxOptions) (*sql.Tx, error) {
	select {
	case db.host.admission <- struct{}{}:
		defer func() { <-db.host.admission }()
	default:
		return nil, ErrBusy
	}
	return db.DB.BeginTx(ctx, o)
}
