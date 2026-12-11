package update

import (
	"errors"
	"fmt"
	"os"
)

func removeUpdateArtifact(path string) error {
	if err := os.RemoveAll(path); err != nil {
		return fmt.Errorf("could not clean update artifact at %s: %w", path, err)
	}
	return nil
}

func cleanupResult(result, cleanupErr error) error {
	if cleanupErr == nil {
		return result
	}
	return &installFailure{recoveryRequired, errors.Join(result, cleanupErr)}
}
