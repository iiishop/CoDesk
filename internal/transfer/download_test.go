package transfer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestPackageDownload(t *testing.T) {
	data := bytes.Repeat([]byte("0123456789abcdefg"), (32<<20)/17+1)
	for _, tc := range []struct {
		mode        string
		lanes, size int
	}{
		{"eight", 8, 16<<20 + 7}, {"sixteen", 16, len(data)}, {"one", 1, 5 << 20}, {"small", 8, 2<<20 - 1},
		{"ignored", 2, 5 << 20}, {"weak", 2, 5 << 20}, {"missing", 2, 5 << 20}, {"range", 2, 5 << 20}, {"extra", 2, 5 << 20},
		{"changed", 2, 5 << 20}, {"short", 2, 5 << 20}, {"cancel", 4, 8 << 20},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			payload := data[:tc.size]
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			var redirects, probes, full, active, peak, parts atomic.Int32
			ready := make(chan struct{})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/start" {
					redirects.Add(1)
					http.Redirect(w, r, "/file?token=abc", 302)
					return
				}
				if r.URL.RawQuery != "token=abc" {
					t.Error("lost signature")
				}
				w.Header().Set("ETag", `"strong"`)
				switch r.Header.Get("Range") {
				case "":
					full.Add(1)
					w.Write(payload)
					return
				case "bytes=0-0":
					probes.Add(1)
					switch tc.mode {
					case "ignored":
						w.Write(payload)
						return
					case "weak":
						w.Header().Set("ETag", `W/"strong"`)
					case "missing":
						w.Header().Del("ETag")
					case "range":
						w.Header().Set("Content-Range", "bytes 1-1/123")
						w.WriteHeader(206)
						w.Write(payload[:1])
						return
					case "extra":
						w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(payload)))
						w.WriteHeader(206)
						w.Write(payload[:2])
						return
					}
				default:
					if r.Header.Get("If-Match") != `"strong"` {
						t.Error("missing If-Match")
					}
					n := active.Add(1)
					defer active.Add(-1)
					for old := peak.Load(); n > old && !peak.CompareAndSwap(old, n); old = peak.Load() {
					}
					if parts.Add(1) == int32(tc.lanes) {
						close(ready)
					}
					select {
					case <-ready:
					case <-r.Context().Done():
						return
					}
					switch tc.mode {
					case "cancel":
						cancel()
						<-r.Context().Done()
						return
					case "changed":
						w.WriteHeader(412)
						return
					case "short":
						w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", tc.size/2-1, tc.size))
						w.WriteHeader(206)
						w.Write(payload[:5])
						return
					}
				}
				http.ServeContent(w, r, "file.zip", time.Time{}, bytes.NewReader(payload))
			}))
			defer srv.Close()
			dir := t.TempDir()
			dest := filepath.Join(dir, "archive")
			var last int64
			result, err := DownloadPackage(ctx, srv.Client(), srv.URL+"/start", dest, int64(tc.size), tc.lanes, func(n, total int64) {
				if total != int64(tc.size) || n > total || n < last && n != 0 {
					t.Errorf("progress %d -> %d/%d", last, n, total)
				}
				last = n
			})
			if tc.mode == "cancel" {
				files, e := os.ReadDir(dir)
				if !errors.Is(err, context.Canceled) || e != nil || len(files) > 0 || parts.Load() != 4 || full.Load() != 0 {
					t.Fatal(err, e, files, parts.Load())
				}
				return
			}
			if err != nil || last != int64(tc.size) {
				t.Fatal(err, last)
			}
			if err := Verify(ctx, dest, fmt.Sprintf("%x", sha256.Sum256(payload))); err != nil {
				t.Fatal(err)
			}
			switch tc.mode {
			case "one", "small":
				if probes.Load() != 0 || full.Load() != 1 || result.FellBack {
					t.Fatal(result)
				}
			case "eight", "sixteen":
				if redirects.Load() != 1 || probes.Load() != 1 || full.Load() != 0 || int(peak.Load()) != tc.lanes || result.PeakActive != tc.lanes || int(parts.Load()) != tc.lanes {
					t.Fatal(result, peak.Load(), parts.Load(), redirects.Load())
				}
			default:
				if !result.FellBack || probes.Load() != 1 || tc.mode != "ignored" && full.Load() != 1 || tc.mode == "ignored" && full.Load() != 0 {
					t.Fatal(result, full.Load())
				}
				if (tc.mode == "changed" || tc.mode == "short") != (parts.Load() > 0) {
					t.Fatal(parts.Load())
				}
			}
		})
	}
}

func TestRangeFailureAfterProgress(t *testing.T) {
	const total = 4 << 20
	for _, mode := range []string{"cancel", "drift", "idle"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			wrote := make(chan struct{})
			var stopped, full atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("ETag", `"v1"`)
				switch r.Header.Get("Range") {
				case "bytes=0-0":
					w.Header().Set("Content-Range", "bytes 0-0/4194304")
					w.WriteHeader(206)
					w.Write([]byte("x"))
				case "bytes=0-2097151":
					w.Header().Set("Content-Range", "bytes 0-2097151/4194304")
					w.WriteHeader(206)
					w.Write([]byte("x"))
					w.(http.Flusher).Flush()
					<-r.Context().Done()
					stopped.Store(true)
				case "bytes=2097152-4194303":
					select {
					case <-wrote:
					case <-r.Context().Done():
						return
					}
					switch mode {
					case "cancel":
						cancel()
					case "drift":
						w.WriteHeader(412)
					case "idle":
						<-r.Context().Done()
					}
				case "":
					full.Store(true)
					w.Write(make([]byte, total))
				default:
					t.Error(r.Header.Get("Range"))
				}
			}))
			client := srv.Client()
			if mode == "idle" {
				client.Transport = WithIdleTimeout(client.Transport, 250*time.Millisecond)
			}
			dir := t.TempDir()
			dest := filepath.Join(dir, "file")
			resets := 0
			result, err := DownloadPackage(ctx, client, srv.URL, dest, total, 2, func(n, _ int64) {
				if n == 0 {
					resets++
				}
				if n == 1 && resets == 1 {
					close(wrote)
				}
			})
			srv.Close()
			if !stopped.Load() {
				t.Fatal("writer did not stop")
			}
			if mode == "drift" {
				if err != nil || !result.FellBack || !full.Load() || resets != 2 {
					t.Fatal(result, err, resets)
				}
				if err := Verify(ctx, dest, fmt.Sprintf("%x", sha256.Sum256(make([]byte, total)))); err != nil {
					t.Fatal(err)
				}
				return
			}
			want := ErrIdle
			if mode == "cancel" {
				want = context.Canceled
			}
			entries, e := os.ReadDir(dir)
			if !errors.Is(err, want) || full.Load() || e != nil || len(entries) > 0 {
				t.Fatal(err, e, entries)
			}
		})
	}
}

type closeRangeTransport struct{ http.RoundTripper }
type closeRangeBody struct{ io.ReadCloser }

func (b closeRangeBody) Close() error { return errors.Join(b.ReadCloser.Close(), errClose) }
func (tr closeRangeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := tr.RoundTripper.RoundTrip(r)
	if err == nil && resp.StatusCode == 412 {
		resp.Body = closeRangeBody{resp.Body}
	}
	return resp, err
}

func TestRangeCloseFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Header.Get("Range") {
		case "bytes=0-0":
			w.Header().Set("ETag", `"test"`)
			w.Header().Set("Content-Range", "bytes 0-0/4194304")
			w.WriteHeader(206)
			w.Write([]byte("a"))
		case "":
			w.Write(make([]byte, 4<<20))
		default:
			w.WriteHeader(412)
		}
	}))
	defer srv.Close()
	client := srv.Client()
	client.Transport = closeRangeTransport{client.Transport}
	dir := t.TempDir()
	_, err := DownloadPackage(t.Context(), client, srv.URL, filepath.Join(dir, "file"), 4<<20, 2, nil)
	if !errors.Is(err, errClose) {
		t.Fatalf("lost close error: %v", err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) > 0 {
		t.Fatal(files, err)
	}
}
