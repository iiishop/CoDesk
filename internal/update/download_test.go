package update

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/transfer"
)

func TestDownloadCancelAndTamper(t *testing.T) {
	const asset = "CoDesk-2.0.0-windows-x64.zip"
	const payload = "portable archive content"
	for _, mode := range []string{"cancel", "tamper", "verified"} {
		t.Run(mode, func(t *testing.T) {
			downloading := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api":
					fmt.Fprintf(w, `[{"tag_name":"v2.0.0","assets":[{"name":%q,"size":%d},{"name":"SHA256SUMS","size":100}]}]`, asset, len(payload))
				case "/download/v2.0.0/" + asset:
					if mode == "cancel" {
						fmt.Fprint(w, payload[:3])
						w.(http.Flusher).Flush()
						close(downloading)
						<-r.Context().Done()
					} else if mode == "tamper" {
						fmt.Fprint(w, "x"+payload[1:])
					} else {
						fmt.Fprint(w, payload)
					}
				case "/download/v2.0.0/SHA256SUMS":
					fmt.Fprintf(w, "%x  %s\n", sha256.Sum256([]byte(payload)), asset)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			m := New(t.TempDir(), "1.0.0", false, srv.Client())
			m.platform, m.api, m.downloads = "windows-x64", srv.URL+"/api", srv.URL+"/download"
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := m.Check(ctx); err != nil || m.Snapshot().Phase != "available" {
				t.Fatalf("%+v, %v", m.Snapshot(), err)
			}
			done := make(chan error, 1)
			go func() { done <- m.Download(ctx) }()
			if mode == "cancel" {
				select {
				case <-downloading:
					m.Cancel()
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
			}
			err := <-done
			switch mode {
			case "cancel":
				if !errors.Is(err, context.Canceled) || m.Snapshot().Phase != "cancelled" {
					t.Fatalf("%+v, %v", m.Snapshot(), err)
				}
			case "tamper":
				if !errors.Is(err, transfer.ErrChecksum) || m.Snapshot().Phase != "failed" {
					t.Fatalf("%+v, %v", m.Snapshot(), err)
				}
			case "verified":
				if err != nil || m.Snapshot().Phase != "ready" {
					t.Fatalf("%+v, %v", m.Snapshot(), err)
				}
				if err := m.clearDownload(); err != nil {
					t.Fatal(err)
				}
			}
			files, err := os.ReadDir(m.root)
			if err != nil || len(files) != 0 {
				t.Fatalf("updates directory: %v, %v", files, err)
			}
		})
	}
}
