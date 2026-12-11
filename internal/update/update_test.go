package update

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSelectReleaseChannels(t *testing.T) {
	data := `[
		{"tag_name":"v99.0.0","draft":true},
		{"tag_name":"v3.0.0-beta.2","prerelease":true,"assets":[{"name":"CoDesk-3.0.0-beta.2-windows-x64.zip","size":10},{"name":"SHA256SUMS","size":80}]},
		{"tag_name":"v2.0.0","assets":[{"name":"CoDesk-2.0.0-windows-x64.zip","size":10},{"name":"SHA256SUMS","size":80}]}
	]`
	for _, tc := range []struct {
		preview bool
		want    string
	}{{false, "2.0.0"}, {true, "3.0.0-beta.2"}} {
		got, err := selectRelease(strings.NewReader(data), "1.0.0", "windows-x64", tc.preview)
		if err != nil || got == nil || got.Version != tc.want {
			t.Fatalf("preview=%v: %+v, %v", tc.preview, got, err)
		}
	}
}

func TestPortableTransactionRestoresOriginalAfterFailedReady(t *testing.T) {
	for _, layout := range []string{"windows-x64", "macos-arm64"} {
		t.Run(layout, func(t *testing.T) {
			parent := t.TempDir()
			spec, err := portableLayout(layout)
			if err != nil {
				t.Fatal(err)
			}
			live := filepath.Join(parent, spec.root)
			staged := filepath.Join(parent, "incoming")
			for path, body := range map[string]string{live: "original", staged: "replacement"} {
				exe := filepath.Join(path, spec.executable)
				if err := os.MkdirAll(filepath.Dir(exe), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(exe, []byte(body), 0700); err != nil {
					t.Fatal(err)
				}
			}
			bad := errors.New("readiness failed")
			err = replace(context.Background(), live, staged, func(ctx context.Context) error {
				got, err := os.ReadFile(filepath.Join(live, spec.executable))
				if err != nil || string(got) != "replacement" {
					t.Fatalf("%q, %v", got, err)
				}
				return bad
			})
			if !errors.Is(err, bad) {
				t.Fatalf("got %v", err)
			}
			got, err := os.ReadFile(filepath.Join(live, spec.executable))
			if err != nil || string(got) != "original" {
				t.Fatalf("%q, %v", got, err)
			}
			if err := replace(context.Background(), live, staged, func(context.Context) error { return nil }); err != nil {
				t.Fatal("retry after rollback:", err)
			}
			got, err = os.ReadFile(filepath.Join(live, spec.executable))
			if err != nil || string(got) != "replacement" {
				t.Fatalf("%q, %v", got, err)
			}
		})
	}
}
