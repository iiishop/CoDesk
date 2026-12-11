package noderuntime

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/iiishop/CoDesk/internal/transfer"
)

func TestInstallerCommitsOnlyVerifiedArchive(t *testing.T) {
	var payload bytes.Buffer
	archive := zip.NewWriter(&payload)
	for name, body := range map[string]string{"node.exe": "portable node", "LICENSE": "license"} {
		entry, err := archive.Create("node-" + Version + "-win-x64/" + name)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprint(entry, body)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []string{"verified", "tampered", "cancelled"} {
		t.Run(scenario, func(t *testing.T) {
			digest := sha256.Sum256(payload.Bytes())
			if scenario == "tampered" {
				digest[0] ^= 1
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/" + Version + "/SHASUMS256.txt":
					fmt.Fprintf(w, "%x  node-%s-win-x64.zip\n", digest, Version)
				case "/" + Version + "/node-" + Version + "-win-x64.zip":
					w.Write(payload.Bytes())
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			root := t.TempDir()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			err := install(ctx, server.Client(), server.URL, "windows", "amd64", root, func(_, _ int64) {
				if scenario == "cancelled" {
					cancel()
				}
			})
			switch scenario {
			case "verified":
				if err != nil {
					t.Fatal(err)
				}
				content, err := os.ReadFile(filepath.Join(root, Version, "node.exe"))
				if err != nil || string(content) != "portable node" {
					t.Fatalf("%q, %v", content, err)
				}
			case "tampered":
				if !errors.Is(err, transfer.ErrChecksum) {
					t.Fatalf("got %v", err)
				}
			case "cancelled":
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("got %v", err)
				}
			}
			entries, err := os.ReadDir(root)
			if err != nil {
				t.Fatal(err)
			}
			want := 0
			if scenario == "verified" {
				want = 1
			}
			if len(entries) != want {
				t.Fatalf("unexpected files: %v", entries)
			}
		})
	}
}
