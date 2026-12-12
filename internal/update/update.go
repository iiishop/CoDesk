package update

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/iiishop/CoDesk/internal/transfer"
	"golang.org/x/mod/semver"
)

const repository = "https://github.com/iiishop/CoDesk"
const releasesAPI = "https://api.github.com/repos/iiishop/CoDesk/releases"

type Release struct {
	Version    string `json:"version"`
	Tag        string `json:"tag"`
	Notes      string `json:"notes"`
	Page       string `json:"page"`
	Prerelease bool   `json:"prerelease"`
	Asset      string `json:"asset"`
	Bytes      int64  `json:"bytes"`
}

type Snapshot struct {
	Phase         string   `json:"phase"`
	Release       *Release `json:"release"`
	ReceivedBytes int64    `json:"receivedBytes"`
	TotalBytes    int64    `json:"totalBytes"`
	Message       string   `json:"message"`
}

type Manager struct {
	mu        sync.Mutex
	state     Snapshot
	cancel    context.CancelFunc
	root      string
	version   string
	preview   bool
	client    *http.Client
	file      string
	digest    string
	platform  string
	api       string
	downloads string
}

func Platform() string {
	switch {
	case runtime.GOOS == "windows" && runtime.GOARCH == "amd64":
		return "windows-x64"
	case runtime.GOOS == "darwin" && runtime.GOARCH == "arm64":
		return "macos-arm64"
	default:
		return ""
	}
}

func New(root, version string, preview bool, client *http.Client) *Manager {
	return &Manager{state: Snapshot{Phase: "idle"}, root: root, version: version,
		preview: preview, client: client, platform: Platform(), api: releasesAPI, downloads: repository + "/releases/download"}
}

func (m *Manager) Snapshot() Snapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.state
}

func (m *Manager) Cancel() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cancel != nil {
		m.cancel()
	}
}

func (m *Manager) SetPreview(preview bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.busy() {
		return errors.New("an update operation is in progress")
	}
	if m.preview != preview {
		if err := m.clearDownload(); err != nil {
			return err
		}
		m.preview = preview
		m.state = Snapshot{Phase: "idle"}
	}
	return nil
}

func (m *Manager) busy() bool {
	return m.cancel != nil || m.state.Phase == "installing"
}

func (m *Manager) clearDownload() error {
	if m.file != "" {
		if err := removeUpdateArtifact(filepath.Dir(m.file)); err != nil {
			m.state.Phase, m.state.Message = "failed", err.Error()
			return err
		}
	}
	m.file, m.digest = "", ""
	return nil
}

func (m *Manager) beginCheck(parent context.Context) (context.Context, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.busy() {
		return nil, false, errors.New("an update operation is in progress")
	}
	if err := m.clearDownload(); err != nil {
		return nil, false, err
	}
	m.state = Snapshot{Phase: "checking"}
	ctx, cancel := context.WithCancel(parent)
	m.cancel = cancel
	return ctx, m.preview, nil
}

func (m *Manager) Check(parent context.Context) error {
	return m.check(parent, false)
}

func (m *Manager) CheckAtStartup(parent context.Context) error {
	return m.check(parent, true)
}

func (m *Manager) check(parent context.Context, background bool) error {
	ctx, preview, err := m.beginCheck(parent)
	if err != nil {
		return err
	}
	var best *Release
	if m.platform != "" {
		for page := 1; ; page++ {
			resp, fetchErr := transfer.Fetch(ctx, m.client, fmt.Sprintf("%s?per_page=100&page=%d", m.api, page))
			if fetchErr != nil {
				err = fetchErr
				break
			}
			found, parseErr := selectRelease(resp.Body, m.version, m.platform, preview)
			more := strings.Contains(resp.Header.Get("Link"), `rel="next"`)
			parseErr = errors.Join(parseErr, resp.Body.Close())
			if parseErr != nil {
				err = parseErr
				break
			}
			if found != nil && (best == nil || semver.Compare(found.Tag, best.Tag) > 0) {
				best = found
			}
			if !more {
				break
			}
			if page == 20 {
				err = errors.New("release listing exceeds pagination limit")
				break
			}
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var transportError *url.Error
	if background && ctx.Err() == nil && errors.As(err, &transportError) {
		if err := m.finish(ctx, nil); err != nil {
			return err
		}
		m.state = Snapshot{Phase: "idle"}
		return nil
	}
	if err = m.finish(ctx, err); err != nil {
		return err
	}
	m.state.Release = best
	switch {
	case m.platform == "":
		m.state.Phase = "unsupported"
	case best != nil:
		m.state.Phase = "available"
	default:
		m.state.Phase = "current"
	}
	return nil
}

func (m *Manager) finish(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		if err == nil {
			err = ctx.Err()
		} else if !errors.Is(err, ctx.Err()) {
			err = errors.Join(ctx.Err(), err)
		}
	}
	m.cancel()
	m.cancel = nil
	if err != nil {
		m.state.Phase = "failed"
		if errors.Is(err, context.Canceled) {
			m.state.Phase = "cancelled"
		}
		m.state.Message = err.Error()
	}
	return err
}

func selectRelease(in io.Reader, current, platform string, preview bool) (*Release, error) {
	type asset struct {
		Name string `json:"name"`
		Size int64  `json:"size"`
	}
	var listings []struct {
		Tag        string  `json:"tag_name"`
		Draft      bool    `json:"draft"`
		Prerelease bool    `json:"prerelease"`
		Body       string  `json:"body"`
		Assets     []asset `json:"assets"`
	}
	if err := json.NewDecoder(io.LimitReader(in, 16<<20)).Decode(&listings); err != nil {
		return nil, err
	}
	var best *Release
	for _, item := range listings {
		if item.Draft || !semver.IsValid(item.Tag) || semver.Canonical(item.Tag) != item.Tag ||
			semver.Compare(item.Tag, "v"+current) <= 0 || (best != nil && semver.Compare(item.Tag, best.Tag) <= 0) {
			continue
		}
		pre := semver.Prerelease(item.Tag) != ""
		if item.Prerelease != pre || (pre && !preview) {
			continue
		}
		version := strings.TrimPrefix(item.Tag, "v")
		expected := fmt.Sprintf("CoDesk-%s-%s.zip", version, platform)
		var bytes int64
		var matchingAssets, matchingChecksums int
		for _, file := range item.Assets {
			switch file.Name {
			case expected:
				if file.Size > 0 && file.Size <= transfer.MaxPackageBytes {
					bytes = file.Size
					matchingAssets++
				}
			case "SHA256SUMS":
				if file.Size > 0 && file.Size <= 1<<20 {
					matchingChecksums++
				}
			}
		}
		if matchingAssets == 1 && matchingChecksums == 1 {
			best = &Release{Version: version, Tag: item.Tag, Notes: item.Body, Page: repository + "/releases/tag/" + item.Tag,
				Prerelease: pre, Asset: expected, Bytes: bytes}
		}
	}
	return best, nil
}

func (m *Manager) beginDownload(parent context.Context) (context.Context, Release, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.busy() || m.state.Release == nil || m.state.Phase == "ready" {
		return nil, Release{}, errors.New("no available update to download")
	}
	release := *m.state.Release
	if err := m.clearDownload(); err != nil {
		return nil, Release{}, err
	}
	m.state = Snapshot{Phase: "downloading", Release: &release, TotalBytes: release.Bytes}
	ctx, cancel := context.WithCancel(parent)
	m.cancel = cancel
	return ctx, release, nil
}

func (m *Manager) Download(parent context.Context) error {
	return m.DownloadWithLanes(parent, transfer.DefaultLanes)
}

func (m *Manager) DownloadWithLanes(parent context.Context, lanes int) error {
	ctx, release, err := m.beginDownload(parent)
	if err != nil {
		return err
	}
	stage, file, digest, err := m.download(ctx, release, lanes)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err = m.finish(ctx, err); err != nil {
		if stage != "" {
			if cleanupErr := removeUpdateArtifact(stage); cleanupErr != nil {
				m.file = file
				err = errors.Join(err, cleanupErr)
				m.state.Message = err.Error()
			}
		}
		return err
	}
	m.file, m.digest = file, digest
	m.state.Phase = "ready"
	return nil
}

func (m *Manager) download(ctx context.Context, release Release, lanes int) (stage, file, digest string, err error) {
	if err = os.MkdirAll(m.root, 0700); err != nil {
		return
	}
	stage, err = os.MkdirTemp(m.root, "download-")
	if err != nil {
		return
	}
	base := m.downloads + "/" + release.Tag
	file = filepath.Join(stage, release.Asset)
	_, err = transfer.DownloadPackage(ctx, m.client, base+"/"+release.Asset, file, release.Bytes, lanes, func(received, _ int64) {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.state.ReceivedBytes = received
	})
	if err != nil {
		return
	}
	m.mu.Lock()
	m.state.Phase = "verifying"
	received := m.state.ReceivedBytes
	m.mu.Unlock()
	if received != release.Bytes {
		err = errors.New("release asset size mismatch")
		return
	}
	resp, err := transfer.Fetch(ctx, m.client, base+"/SHA256SUMS")
	if err != nil {
		return
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	digest, err = transfer.FindChecksum(resp.Body, release.Asset)
	if err == nil {
		err = transfer.Verify(ctx, file, digest)
	}
	return
}
