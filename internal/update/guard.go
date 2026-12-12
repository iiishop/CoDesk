package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

var ErrWorkspaceBusy = errors.New("CoDesk is already running or applying an update")

// Guard holds the workspace gate for the lifetime of the returned handle.
func Guard(data string, exclusive bool) (*os.File, error) {
	if err := os.MkdirAll(data, 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(data, "workspace.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := lock(file, exclusive); err != nil {
		return nil, errors.Join(fmt.Errorf("acquire workspace gate: %w", err), file.Close())
	}
	return file, nil
}
