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
	"time"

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
				var failure *InstallError
				if !errors.As(err, &failure) || failure.Phase != "verifying" {
					t.Fatal("wrong checksum stage")
				}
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

func TestIdleDownload(t *testing.T) {
	for _, mode := range []string{"progress", "stall", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for range 6 {
					fmt.Fprint(w, "a")
					w.(http.Flusher).Flush()
					if mode != "progress" {
						<-r.Context().Done()
						return
					}
					time.Sleep(50 * time.Millisecond)
				}
			}))
			defer server.Close()
			client := server.Client()
			client.Transport = idleTransport{client.Transport, 200 * time.Millisecond}
			dest := filepath.Join(t.TempDir(), "node")
			err := transfer.Download(ctx, client, server.URL, dest, func(n, _ int64) {
				if n > 0 && mode == "cancel" {
					cancel()
				}
			})
			switch mode {
			case "progress":
				if err != nil {
					t.Fatal(err)
				}
			case "stall":
				if !errors.Is(err, errIdle) {
					t.Fatal(err)
				}
			case "cancel":
				if !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			}
			if err != nil {
				if _, e := os.Stat(dest); !errors.Is(e, os.ErrNotExist) {
					t.Error("partial download retained")
				}
			}
		})
	}
}
