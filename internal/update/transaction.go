package update

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

type layout struct {
	root       string
	executable string
	marker     string
	sidecar    string
}

func portableLayout(platform string) (layout, error) {
	switch platform {
	case "windows-x64":
		return layout{"CoDesk", "CoDesk.exe", "portable.json", filepath.Join("sidecar", "host.mjs")}, nil
	case "macos-arm64":
		return layout{"CoDesk.app", filepath.Join("Contents", "MacOS", "CoDesk"),
			filepath.Join("Contents", "Resources", "portable.json"), filepath.Join("Contents", "Resources", "sidecar", "host.mjs")}, nil
	default:
		return layout{}, errors.New("portable updates are unsupported on this platform")
	}
}

func replace(ctx context.Context, live, staged string, ready func(context.Context) error) error {
	backup := live + ".codesk-backup"
	if _, err := os.Lstat(backup); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return err
		}
		return fmt.Errorf("previous update backup needs recovery at %s", backup)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Rename(live, backup); err != nil {
		return err
	}
	if err := os.Rename(staged, live); err != nil {
		return errors.Join(err, os.Rename(backup, live))
	}
	if err := ready(ctx); err != nil {
		if moveErr := os.Rename(live, staged); moveErr != nil {
			return errors.Join(err, fmt.Errorf("could not move failed install; original remains at %s: %w", backup, moveErr))
		}
		return errors.Join(err, os.Rename(backup, live))
	}
	return os.RemoveAll(backup)
}
