package transfer

import (
	"archive/zip"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExtractZipRejectsUnsafeEntries(t *testing.T) {
	for _, entry := range []string{"../outside", "C:/escape", "dir/escape:stream", "dir/CON.txt", "dir/../escape"} {
		t.Run(entry, func(t *testing.T) {
			parent := t.TempDir()
			file, err := os.Create(filepath.Join(parent, "file.zip"))
			if err != nil {
				t.Fatal(err)
			}
			archive := zip.NewWriter(file)
			f, err := archive.Create(entry)
			if err != nil {
				t.Fatal(err)
			}
			f.Write([]byte("fixture"))
			archive.Close()
			file.Close()
			if err := ExtractZip(context.Background(), file.Name(), filepath.Join(parent, "staging")); err == nil {
				t.Fatal("unsafe entry was accepted")
			}
		})
	}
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
