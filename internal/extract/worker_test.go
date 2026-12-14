package extract

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEncodedLimit(t *testing.T) {
	b := bytes.Repeat([]byte("&"), maxOutput/6+1)
	if _, _, e := Run(t.Context(), ".txt", b); e == nil || errors.Is(e, ErrIsolation) || !strings.Contains(e.Error(), "拆分") {
		t.Fatalf("escaped JSON limit: %v", e)
	}
}
func TestTimeout(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, e := Run(ctx, ".txt", []byte("ok")); !errors.Is(e, ErrIsolation) {
		t.Fatal(e)
	}
}
func TestNoWorkerNoFallback(t *testing.T) {
	if _, _, e := run(t.Context(), filepath.Join(t.TempDir(), "missing"), ".txt", []byte("private")); !errors.Is(e, ErrIsolation) {
		t.Fatal(e)
	}
}

func TestMarkdownWorker(t *testing.T) {
	exe := os.Getenv("CODESK_TEST_PACKAGED_WORKER")
	if exe == "" {
		var e error
		exe, e = os.Executable()
		if e != nil {
			t.Fatal(e)
		}
	}

	for _, tc := range []struct{ name, raw, want, problem string }{
		{"utf8", "中文", "中文", ""},
		{"bom", "\ufeff中文", "中文", ""},
		{"le", "\xff\xfe\x2d\x4e\x3d\xd8\x00\xde", "中😀", ""},
		{"be", "\xfe\xff\x4e\x2d\xd8\x3d\xde\x00", "中😀", ""},
		{"odd", "\xff\xfex", "", "UTF-16"},
		{"high", "\xfe\xff\xd8\x00", "", "UTF-16"},
		{"low", "\xff\xfe\x00\xdc", "", "UTF-16"},
		{"unpaired", "\xfe\xff\xd8\x00\x4e\x2d", "", "UTF-16"},
		{"invalid", "\xff", "", "UTF-8"},
		{"nul", "文\x00字", "", "空字符"},
		{"wideNul", "\xfe\xff\x00\x00", "", "空字符"},
		{"oversize", strings.Repeat("a", maxOutput+1), "", "拆分"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, state, err := run(t.Context(), exe, ".md", []byte(tc.raw))
			if tc.problem != "" {
				if err == nil || errors.Is(err, ErrIsolation) || !strings.Contains(err.Error(), tc.problem) || got != "" || state != "" {
					t.Fatalf("state=%q err=%v", state, err)
				}
			} else if got != tc.want || state != "ready" || err != nil {
				t.Fatalf("len=%d state=%q err=%v", len(got), state, err)
			}
		})
	}
}

func TestMarkdownEncodedBoundary(t *testing.T) {
	frame, err := json.Marshal(result{State: "ready"})
	if err != nil {
		t.Fatal(err)
	}
	body := bytes.Repeat([]byte("a"), maxOutput-len(frame))
	if got, state, err := Run(t.Context(), ".md", body); err != nil || state != "ready" || got != string(body) {
		t.Fatal(len(got), state, err)
	}
	if _, _, err := Run(t.Context(), ".md", append(body, 'a')); err == nil || !strings.Contains(err.Error(), "拆分") {
		t.Fatal(err)
	}
}

func TestMarkdownOriginalBoundary(t *testing.T) {
	b := make([]byte, (100<<20)+1)
	missing := filepath.Join(t.TempDir(), "missing")
	if _, _, e := run(t.Context(), missing, ".md", b[:len(b)-1]); !errors.Is(e, ErrIsolation) {
		t.Fatal(e)
	}
	if _, _, e := run(t.Context(), missing, ".md", b); e == nil || errors.Is(e, ErrIsolation) || !strings.Contains(e.Error(), "100 MiB") {
		t.Fatal(e)
	}
}
