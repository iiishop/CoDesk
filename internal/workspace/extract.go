package workspace

import (
	"context"
	"errors"
	"strings"
	"unicode/utf8"
)

func extract(ctx context.Context, ext string, data []byte) (string, string, error) {
	switch ext {
	case ".md", ".txt":
		if utf8.Valid(data) && !strings.ContainsRune(string(data), 0) {
			return strings.TrimPrefix(string(data), "\ufeff"), "ready", nil
		}
	}
	return "", "", errors.New("unsupported or invalid content")
}
