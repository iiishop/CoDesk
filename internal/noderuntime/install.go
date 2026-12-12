package noderuntime

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/iiishop/CoDesk/internal/transfer"
)

const Version = "v24.24.0"

func Install(ctx context.Context, client *http.Client, managed string, progress transfer.Progress) error {
	return InstallWithLanes(ctx, client, managed, transfer.DefaultLanes, progress)
}

func InstallWithLanes(ctx context.Context, client *http.Client, managed string, lanes int, progress transfer.Progress) error {
	return install(ctx, client, "https://nodejs.org/dist", runtime.GOOS, runtime.GOARCH, managed, lanes, progress)
}

type InstallError struct {
	Phase string
	Err   error
}

func (e *InstallError) Error() string { return e.Err.Error() }
func (e *InstallError) Unwrap() error { return e.Err }

func install(ctx context.Context, client *http.Client, base, goos, arch, managed string, lanes int, progress transfer.Progress) (err error) {
	phase := "downloading"
	defer func() {
		if err != nil {
			err = &InstallError{phase, err}
		}
	}()
	prefix, suffix := "", ""
	switch {
	case goos == "windows" && arch == "amd64":
		prefix, suffix = "node-"+Version+"-win-x64", ".zip"
	case goos == "darwin" && arch == "arm64":
		prefix, suffix = "node-"+Version+"-darwin-arm64", ".tar.gz"
	default:
		return errors.New("managed Node is available on Windows x64 and macOS arm64")
	}
	if err := os.MkdirAll(managed, 0700); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(managed, ".install-")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(stage)) }()
	url := base + "/" + Version
	list, err := transfer.Fetch(ctx, client, url+"/SHASUMS256.txt")
	if err != nil {
		return err
	}
	name := prefix + suffix
	digest, err := transfer.FindChecksum(list.Body, name)
	err = errors.Join(err, list.Body.Close())
	if err != nil {
		return err
	}
	archive := filepath.Join(stage, "official"+suffix)
	if _, err := transfer.DownloadPackage(ctx, client, url+"/"+name, archive, 0, lanes, progress); err != nil {
		return err
	}
	phase = "verifying"
	if err := transfer.Verify(ctx, archive, digest); err != nil {
		return err
	}
	phase = "extracting"
	payload := filepath.Join(stage, "runtime")
	if err := os.Mkdir(payload, 0700); err != nil {
		return err
	}
	if suffix == ".zip" {
		err = unpackWindows(ctx, archive, payload, prefix)
	} else {
		err = unpackDarwin(ctx, archive, payload, prefix)
	}
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Publish by rename. A concurrent install or an existing runtime keeps its files.
	destination := filepath.Join(managed, Version)
	if err := os.Rename(payload, destination); err != nil {
		return fmt.Errorf("publish private Node runtime: %w", err)
	}
	return nil
}

func unpackWindows(ctx context.Context, archive, dest, prefix string) (err error) {
	r, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := r.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	for _, required := range []string{"node.exe", "LICENSE"} {
		var found bool
		for _, item := range r.File {
			if item.Name != prefix+"/"+required {
				continue
			}
			if found || !item.Mode().IsRegular() || item.UncompressedSize64 > transfer.MaxPackageBytes {
				return errors.New("invalid Node archive entry")
			}
			in, err := item.Open()
			if err != nil {
				return err
			}
			err = errors.Join(transfer.WriteEntry(ctx, in, filepath.Join(dest, required), 0700, int64(item.UncompressedSize64)), in.Close())
			if err != nil {
				return err
			}
			found = true
		}
		if !found {
			return fmt.Errorf("Node archive is missing %s", required)
		}
	}
	return nil
}

func unpackDarwin(ctx context.Context, archive, dest, prefix string) (err error) {
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := file.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	gz, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := gz.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	tarball := tar.NewReader(transfer.ContextReader{Context: ctx, Reader: io.LimitReader(gz, 512<<20)})
	seen := map[string]bool{}
	for {
		item, err := tarball.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		var local string
		switch strings.TrimPrefix(item.Name, prefix+"/") {
		case "bin/node":
			local = "node"
		case "LICENSE":
			local = "LICENSE"
		default:
			continue
		}
		if !strings.HasPrefix(item.Name, prefix+"/") || seen[local] || item.Typeflag != tar.TypeReg || item.Size > transfer.MaxPackageBytes {
			return errors.New("invalid Node archive entry")
		}
		if err := transfer.WriteEntry(ctx, tarball, filepath.Join(dest, local), 0700, item.Size); err != nil {
			return err
		}
		seen[local] = true
	}
	if !seen["node"] || !seen["LICENSE"] {
		return errors.New("Node archive is missing the runtime or license")
	}
	return nil
}
