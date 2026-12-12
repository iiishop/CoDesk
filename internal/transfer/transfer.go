package transfer

import (
	"archive/zip"
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
)

var ErrChecksum = errors.New("SHA-256 mismatch")

const MaxPackageBytes = 300 << 20

type Progress func(received, total int64)

type ContextReader struct {
	Context context.Context
	Reader  io.Reader
}

func (r ContextReader) Read(p []byte) (int, error) {
	if err := r.Context.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func Fetch(ctx context.Context, client *http.Client, url string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, errors.Join(fmt.Errorf("HTTP %d", resp.StatusCode), resp.Body.Close())
	}
	return resp, nil
}

func Download(ctx context.Context, client *http.Client, url, dest string, progress Progress) error {
	resp, err := Fetch(ctx, client, url)
	if err != nil {
		return err
	}
	if resp.ContentLength > MaxPackageBytes {
		return errors.Join(errors.New("download exceeds size limit"), resp.Body.Close())
	}
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errors.Join(err, resp.Body.Close())
	}
	var received int64
	buf := make([]byte, 64*1024)
	if progress != nil {
		progress(0, max(resp.ContentLength, 0))
	}
	for {
		n, readErr := resp.Body.Read(buf)
		if n != 0 {
			received += int64(n)
			if received > MaxPackageBytes {
				err = errors.New("download exceeds size limit")
				break
			}
			if _, err = out.Write(buf[:n]); err != nil {
				break
			}
			if progress != nil {
				progress(received, max(resp.ContentLength, 0))
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			err = readErr
			break
		}
	}
	if err == nil {
		err = ctx.Err()
	}
	err = errors.Join(err, out.Close(), resp.Body.Close())
	if err != nil {
		err = errors.Join(err, os.Remove(dest))
	}
	return err
}

func FindChecksum(r io.Reader, name string) (string, error) {
	scanner := bufio.NewScanner(io.LimitReader(r, 1<<20))
	var digest string
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) != 2 || strings.TrimPrefix(fields[1], "*") != name {
			continue
		}
		if digest != "" {
			return "", errors.New("duplicate SHA-256 entry")
		}
		bytes, err := hex.DecodeString(fields[0])
		if err != nil || len(bytes) != sha256.Size {
			return "", errors.New("invalid SHA-256 entry")
		}
		digest = strings.ToLower(fields[0])
	}
	if err := scanner.Err(); err != nil {
		return "", err
	}
	if digest == "" {
		return "", fmt.Errorf("no SHA-256 entry for %s", name)
	}
	return digest, nil
}

func Verify(ctx context.Context, file, want string) (err error) {
	in, err := os.Open(file)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := in.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	hash := sha256.New()
	if _, err := io.Copy(hash, ContextReader{ctx, in}); err != nil {
		return err
	}
	if hex.EncodeToString(hash.Sum(nil)) != want {
		return ErrChecksum
	}
	return ctx.Err()
}

func ExtractZip(ctx context.Context, file, dest string) (err error) {
	r, err := zip.OpenReader(file)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := r.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	if err := os.Mkdir(dest, 0700); err != nil {
		return err
	}
	var total uint64
	names := make(map[string]string)
	for _, item := range r.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := strings.TrimSuffix(item.Name, "/")
		if !safePath(name) {
			return fmt.Errorf("invalid zip path %q", name)
		}
		for p := name; p != "."; p = path.Dir(p) {
			key := strings.ToLower(p)
			if previous, ok := names[key]; ok && previous != p {
				return fmt.Errorf("inconsistent case in zip path %q", p)
			}
			names[key] = p
		}
		target := filepath.Join(dest, filepath.FromSlash(name))
		if item.Mode().Type() == os.ModeDir {
			if err := os.MkdirAll(target, 0755); err != nil {
				return err
			}
			continue
		}
		if !item.Mode().IsRegular() || item.UncompressedSize64 > (768<<20)-total {
			return fmt.Errorf("unsupported zip entry %q", name)
		}
		total += item.UncompressedSize64
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		in, err := item.Open()
		if err != nil {
			return err
		}
		mode := os.FileMode(0644) | (item.Mode().Perm() & 0111)
		err = errors.Join(WriteEntry(ctx, in, target, mode, int64(item.UncompressedSize64)), in.Close())
		if err != nil {
			return err
		}
	}
	return ctx.Err()
}

func WriteEntry(ctx context.Context, in io.Reader, target string, mode os.FileMode, size int64) error {
	out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	written, err := io.Copy(out, io.LimitReader(ContextReader{ctx, in}, size+1))
	if err == nil && written != size {
		err = errors.New("archive entry size mismatch")
	}
	return errors.Join(err, out.Close())
}

func safePath(name string) bool {
	if !filepath.IsLocal(filepath.FromSlash(name)) || path.Clean(name) != name || name == "." || strings.ContainsAny(name, "\\:*?\"<>|") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if strings.TrimRight(part, " .") != part {
			return false
		}
		base := strings.ToUpper(strings.SplitN(part, ".", 2)[0])
		switch base {
		case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
			return false
		}
		if len(base) > 3 && (strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) {
			if strings.Contains("123456789¹²³", base[3:]) {
				return false
			}
		}
	}
	return true
}
