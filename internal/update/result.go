package update

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const (
	resultFile             = "last-install-result"
	resultLimit            = 4096
	installing             = "installing"
	installed              = "installed"
	installationFailed     = "failed"
	installationRolledBack = "rolled_back"
	recoveryRequired       = "recovery_required"
)

type installFailure struct {
	status string
	cause  error
}

func (e *installFailure) Error() string { return e.cause.Error() }
func (e *installFailure) Unwrap() error { return e.cause }

func installStatus(err error) string {
	if err == nil {
		return installed
	}
	var failure *installFailure
	if errors.As(err, &failure) {
		return failure.status
	}
	return installationFailed
}

func installResult(err error) string {
	status := installStatus(err)
	if err == nil {
		return status
	}
	return status + ": " + err.Error()
}

func writeInstallResult(root, result string) (err error) {
	result = strings.ToValidUTF8(result, "?")
	if len(result) > resultLimit {
		end := resultLimit - 3
		for !utf8.RuneStart(result[end]) {
			end--
		}
		result = result[:end] + "..."
	}
	file, err := os.CreateTemp(root, ".install-result-")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			if removeErr := os.Remove(file.Name()); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				err = errors.Join(err, removeErr)
			}
		}
	}()
	_, writeErr := file.WriteString(result)
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(root, resultFile))
}

func LastResult(root string) string {
	file, err := os.Open(filepath.Join(root, resultFile))
	if err != nil {
		return ""
	}

	data, err := io.ReadAll(io.LimitReader(file, resultLimit+1))
	if err = errors.Join(err, file.Close()); err != nil || len(data) > resultLimit || !utf8.Valid(data) {
		return ""
	}
	return string(data)
}
