package update

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/iiishop/CoDesk/internal/canvas"
	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/transfer"
)

func replaceWorkspace(ctx context.Context, live, staged, data string, ready func(context.Context) error) (result error) {
	db := filepath.Join(data, store.Filename)
	journals := []string{db + "-journal", db + "-wal", db + "-shm"}
	for _, journal := range journals {
		if _, err := os.Lstat(journal); !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("workspace must be closed and clean before updating: %s", filepath.Base(journal))
		}
	}
	backupDir, err := os.MkdirTemp(data, ".pre-update-")
	if err != nil {
		return err
	}
	preserve := false
	defer func() {
		if !preserve {
			result = cleanupResult(result, removeUpdateArtifact(backupDir))
		}
	}()
	backup := filepath.Join(backupDir, store.Filename)
	if err := copyDatabase(ctx, db, backup); err != nil {
		return err
	}
	if err := canvas.CopyReferenced(ctx, backup, data, backupDir); err != nil {
		return err
	}
	return replace(ctx, live, staged, func(ctx context.Context) error {
		err := ready(ctx)
		if err == nil {
			return nil
		}
		for _, journal := range journals {
			if removeErr := os.Remove(journal); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				preserve = true
				return &installFailure{recoveryRequired, errors.Join(err, fmt.Errorf("workspace recovery copy remains at %s: %w", backup, removeErr))}
			}
		}
		if restoreErr := canvas.CopyReferenced(ctx, backup, backupDir, data); restoreErr != nil {
			preserve = true
			return &installFailure{recoveryRequired, errors.Join(err, fmt.Errorf("workspace recovery copy remains at %s: %w", backup, restoreErr))}
		}
		if restoreErr := os.Rename(backup, db); restoreErr != nil {
			preserve = true
			return &installFailure{recoveryRequired, errors.Join(err, fmt.Errorf("workspace recovery copy remains at %s: %w", backup, restoreErr))}
		}
		return err
	})
}

func copyDatabase(ctx context.Context, db, backup string) error {
	info, err := os.Lstat(db)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("workspace database path is redirected")
	}
	file, err := os.Open(db)
	if err != nil {
		return err
	}
	err = errors.Join(transfer.WriteEntry(ctx, file, backup, 0600, info.Size()), file.Close())
	if err != nil {
		return err
	}
	copy, err := os.OpenFile(backup, os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	return errors.Join(copy.Sync(), copy.Close())
}
