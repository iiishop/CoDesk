package transfer

import (
	"archive/zip"
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExtractZipAcceptsDotPrefixedEntries(t *testing.T) {
	const root = "CoDesk/sidecar/node_modules/"
	entries := []zipEntry{
		{root + ".package-lock.json", 0600},
		{root + ".bin/", os.ModeDir | 0755},
		{root + ".bin/runner", 0755},
	}
	file := fixtureZip(t, entries)
	dest := filepath.Join(t.TempDir(), "staging")
	if err := ExtractZip(context.Background(), file, dest); err != nil {
		t.Fatal(err)
	}
	for _, entry := range []string{root + ".package-lock.json", root + ".bin/runner"} {
		body, err := os.ReadFile(filepath.Join(dest, filepath.FromSlash(entry)))
		if err != nil || string(body) != "fixture" {
			t.Fatalf("%s: extracted %q, %v", entry, body, err)
		}
	}
}

func TestExtractZipRejectsUnsafeEntries(t *testing.T) {
	entries := []zipEntry{
		{"./", os.ModeDir | 0755},
		{"../", os.ModeDir | 0755},
		{"../outside", 0600},
		{"/outside", 0600},
		{"C:/escape", 0600},
		{"dir/escape:stream", 0600},
		{"dir/CON.txt", 0600},
		{"dir/../escape", 0600},
		{"dir/./escape", 0600},
		{"dir/link", os.ModeSymlink | 0777},
		{"dir/link/", os.ModeSymlink | 0777},
	}
	for _, entry := range entries {
		t.Run(entry.name, func(t *testing.T) {
			file := fixtureZip(t, []zipEntry{entry})
			dest := filepath.Join(t.TempDir(), "staging")
			if err := ExtractZip(context.Background(), file, dest); err == nil {
				t.Fatal("unsafe entry was accepted")
			}
		})
	}
}

type zipEntry struct {
	name string
	mode os.FileMode
}

func fixtureZip(t *testing.T, entries []zipEntry) string {
	t.Helper()
	file, err := os.Create(filepath.Join(t.TempDir(), "file.zip"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	archive := zip.NewWriter(file)
	for _, entry := range entries {
		header := &zip.FileHeader{Name: entry.name}
		header.SetMode(entry.mode)
		writer, err := archive.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(entry.name, "/") {
			if _, err := writer.Write([]byte("fixture")); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return file.Name()
}

func TestChecksumRequiresExactUniqueFile(t *testing.T) {
	sum := strings.Repeat("1", 64)
	if got, err := FindChecksum(strings.NewReader(sum+"  CoDesk.zip\n"), "CoDesk.zip"); err != nil || got != sum {
		t.Fatalf("%q, %v", got, err)
	}
	if _, err := FindChecksum(strings.NewReader(sum+"  CoDesk.zip\n"+sum+"  CoDesk.zip\n"), "CoDesk.zip"); err == nil {
		t.Fatal("duplicate checksum accepted")
	}
	if _, err := FindChecksum(strings.NewReader(sum+"  Prefix-CoDesk.zip\n"), "CoDesk.zip"); err == nil {
		t.Fatal("wrong filename accepted")
	}
}

func TestVerifyRejectsChangedBytes(t *testing.T) {
	file := filepath.Join(t.TempDir(), "payload")
	if err := os.WriteFile(file, []byte("altered"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Verify(context.Background(), file, strings.Repeat("a", 64)); !errors.Is(err, ErrChecksum) {
		t.Fatalf("got %v", err)
	}
}

type failedCloseBody struct{ *strings.Reader }

var errClose = errors.New("response close failed")

func (failedCloseBody) Close() error { return errClose }

type failedCloseTransport struct{}

func (failedCloseTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: http.StatusOK, Body: failedCloseBody{strings.NewReader("ok")}, ContentLength: 2}, nil
}
func TestDownloadCloseFailure(t *testing.T) {
	client := &http.Client{Transport: failedCloseTransport{}}
	dest := filepath.Join(t.TempDir(), "payload")
	if err := Download(context.Background(), client, "https://fixture.invalid", dest, nil); !errors.Is(err, errClose) {
		t.Fatalf("lost close failure: %v", err)
	}
	if _, err := os.Stat(dest); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed download retained: %v", err)
	}
}
