package update

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/childproc"
	"github.com/iiishop/CoDesk/internal/transfer"
)

type handoff struct {
	PID      int
	Live     string
	Stage    string
	Archive  string
	Digest   string
	Platform string
	Current  string
	Next     string
}

type marker struct {
	App      string `json:"app"`
	Platform string `json:"platform"`
	Version  string `json:"version"`
}

func validate(root string, spec layout, platform, version string) (err error) {
	if real, err := filepath.EvalSymlinks(root); err != nil || !samePath(real, root) {
		return errors.New("portable application path is unavailable or redirected")
	}
	for _, rel := range []string{spec.executable, spec.marker, spec.sidecar} {
		full := filepath.Join(root, rel)
		real, err := filepath.EvalSymlinks(full)
		if err != nil || !samePath(real, full) {
			return fmt.Errorf("portable bundle file is missing or redirected: %s", rel)
		}
		info, err := os.Stat(full)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return fmt.Errorf("invalid portable bundle file: %s", rel)
		}
	}
	f, err := os.Open(filepath.Join(root, spec.marker))
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := f.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	var got marker
	want := marker{App: "CoDesk", Platform: platform, Version: version}
	if err := json.NewDecoder(io.LimitReader(f, 4096)).Decode(&got); err != nil || got != want {
		return errors.New("invalid portable application manifest")
	}
	return nil
}

func samePath(a, b string) bool {
	if Platform() == "windows-x64" {
		return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func (m *Manager) Install(ctx context.Context) error {
	m.mu.Lock()
	if m.busy() || m.state.Phase != "ready" {
		m.mu.Unlock()
		return errors.New("no verified update is ready")
	}
	plan := handoff{PID: os.Getpid(), Archive: m.file, Digest: m.digest, Platform: m.platform, Current: m.version, Next: m.state.Release.Version}
	m.state.Phase = "installing"
	m.mu.Unlock()
	if err := prepare(ctx, plan); err != nil {
		m.mu.Lock()
		m.state.Phase, m.state.Message = "failed", err.Error()
		m.mu.Unlock()
		return err
	}
	return nil
}

// Split the volume before cleaning so ".." cannot climb above a share root.
// Use the plan's path syntax even when testing on a different host.
func windowsCachePath(name string) (volume, rest string) {
	name = strings.ReplaceAll(name, `\`, "/")
	if strings.HasPrefix(name, "//") {
		host, tail, _ := strings.Cut(name[2:], "/")
		share, suffix, _ := strings.Cut(tail, "/")
		if host == "" || host == "." || host == "?" || host == ".." || share == "" || share == "." || share == ".." {
			return "", ""
		}
		return "//" + host + "/" + share, "/" + suffix
	}
	if len(name) >= 3 && name[1:3] == ":/" && (name[0] >= 'A' && name[0] <= 'Z' || name[0] >= 'a' && name[0] <= 'z') {
		return name[:2], name[2:]
	}
	return "", ""
}

func validateCachePath(platform, live, archive string) error {
	invalid := errors.New("update cache must be outside the application")
	equal := func(a, b string) bool { return a == b }
	if platform == "windows-x64" {
		liveVolume, base := windowsCachePath(live)
		archiveVolume, target := windowsCachePath(archive)
		if liveVolume == "" || archiveVolume == "" {
			return invalid
		}
		if !strings.EqualFold(liveVolume, archiveVolume) {
			return nil
		}
		live, archive, equal = base, target, strings.EqualFold
	}
	if !path.IsAbs(live) || !path.IsAbs(archive) {
		return invalid
	}
	live = path.Clean(live)
	for dir := path.Clean(archive); ; dir = path.Dir(dir) {
		if equal(live, dir) {
			return invalid
		}
		if dir == "/" {
			return nil
		}
	}
}

func prepare(ctx context.Context, plan handoff) (err error) {
	spec, err := portableLayout(plan.Platform)
	if err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return err
	}
	plan.Live = filepath.Dir(exe)
	if plan.Platform == "macos-arm64" {
		plan.Live = filepath.Dir(filepath.Dir(plan.Live))
	}
	if filepath.Base(plan.Live) != spec.root || !samePath(filepath.Join(plan.Live, spec.executable), exe) {
		return errors.New("extract CoDesk to its own writable portable application directory before updating")
	}
	if err := validate(plan.Live, spec, plan.Platform, plan.Current); err != nil {
		return err
	}
	if err := validateCachePath(plan.Platform, plan.Live, plan.Archive); err != nil {
		return err
	}
	if err := transfer.Verify(ctx, plan.Archive, plan.Digest); err != nil {
		return err
	}
	plan.Stage, err = os.MkdirTemp(filepath.Dir(plan.Live), ".codesk-update-")
	if err != nil {
		return fmt.Errorf("application directory is not writable: %w", err)
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, removeUpdateArtifact(plan.Stage))
		}
	}()
	// The helper must live outside the directory it replaces and outside user data on a different volume.
	helper := filepath.Join(plan.Stage, "codesk-updater")
	if plan.Platform == "windows-x64" {
		helper += ".exe"
	}
	source, err := os.Open(exe)
	if err != nil {
		return err
	}
	info, err := source.Stat()
	if err != nil {
		return errors.Join(err, source.Close())
	}
	err = errors.Join(transfer.WriteEntry(ctx, source, helper, 0700, info.Size()), source.Close())
	if err != nil {
		return err
	}
	data, err := json.Marshal(plan)
	if err != nil {
		return err
	}
	planFile := filepath.Join(plan.Stage, "plan.json")
	if err := os.WriteFile(planFile, data, 0600); err != nil {
		return err
	}
	cmd := childproc.Command(helper, "--apply-update", planFile)
	cmd.Dir = plan.Stage
	if err := cmd.Start(); err != nil {
		return err
	}
	// Once Start succeeds the helper owns the plan and waits for this process to exit.
	if releaseErr := cmd.Process.Release(); releaseErr != nil {
		log.Printf("release update helper handle: %v", releaseErr)
	}
	return nil
}

func Apply(planFile string) (err error) {
	data, err := os.ReadFile(planFile)
	if err != nil {
		return err
	}
	var plan handoff
	if err := json.Unmarshal(data, &plan); err != nil {
		return err
	}
	spec, err := portableLayout(Platform())
	if err != nil {
		return err
	}
	if plan.Platform != Platform() || filepath.Base(plan.Live) != spec.root ||
		!samePath(planFile, filepath.Join(plan.Stage, "plan.json")) ||
		!strings.HasPrefix(filepath.Base(plan.Stage), ".codesk-update-") ||
		!samePath(filepath.Dir(plan.Stage), filepath.Dir(plan.Live)) {
		return errors.New("invalid update handoff")
	}
	state := filepath.Dir(filepath.Dir(plan.Archive))
	root := filepath.Dir(state)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	if err := waitForExit(ctx, plan.PID); err != nil {
		return errors.Join(err, writeInstallResult(state, installResult(err)))
	}
	guard, err := Guard(root, true)
	if err != nil {
		return errors.Join(err, writeInstallResult(state, installResult(err)))
	}
	defer func() {
		if guard != nil {
			err = errors.Join(err, guard.Close())
		}
	}()
	if err := writeInstallResult(state, installing); err != nil {
		return err
	}
	err = finalizeHandoff(plan, apply(ctx, plan, spec, root))
	if persistErr := writeInstallResult(state, installResult(err)); persistErr != nil {
		return errors.Join(err, persistErr)
	}
	if err != nil && installStatus(err) != recoveryRequired && validate(plan.Live, spec, plan.Platform, plan.Current) == nil {
		// The original remains usable after a pre-replacement failure or confirmed rollback.
		closeErr := guard.Close()
		guard = nil
		if closeErr != nil {
			return errors.Join(err, closeErr)
		}
		err = errors.Join(err, launch(filepath.Join(plan.Live, spec.executable)))
	}
	return err
}

func finalizeHandoff(plan handoff, result error) error {
	if installStatus(result) == recoveryRequired {
		// Keep the handoff and payload available for recovery.
		return result
	}
	// Keep the plan and stage directory while any payload still needs cleanup.
	for _, name := range []string{"unpacked", "ready"} {
		if err := removeUpdateArtifact(filepath.Join(plan.Stage, name)); err != nil {
			return cleanupResult(result, err)
		}
	}
	if result == nil {
		if err := removeUpdateArtifact(filepath.Dir(plan.Archive)); err != nil {
			return cleanupResult(result, err)
		}
	}

	if err := removeUpdateArtifact(filepath.Join(plan.Stage, "plan.json")); err != nil {
		return cleanupResult(result, err)
	}
	if plan.Platform != "windows-x64" {
		return cleanupResult(result, removeUpdateArtifact(plan.Stage))
	}
	// Windows keeps the running helper executable locked.
	return result
}

func apply(ctx context.Context, plan handoff, spec layout, data string) error {
	if err := validate(plan.Live, spec, plan.Platform, plan.Current); err != nil {
		return err
	}
	if err := transfer.Verify(ctx, plan.Archive, plan.Digest); err != nil {
		return err
	}
	unpacked := filepath.Join(plan.Stage, "unpacked")
	if err := transfer.ExtractZip(ctx, plan.Archive, unpacked); err != nil {
		return err
	}
	staged := filepath.Join(unpacked, spec.root)
	if err := validate(staged, spec, plan.Platform, plan.Next); err != nil {
		return err
	}
	exe := filepath.Join(plan.Live, spec.executable)
	return replaceWorkspace(ctx, plan.Live, staged, data, func(ctx context.Context) error {
		return launchReady(ctx, exe, filepath.Join(plan.Stage, "ready"), plan.Next)
	})
}

func launch(exe string, args ...string) error {
	cmd := exec.Command(exe, args...)
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}

func launchReady(ctx context.Context, exe, marker, version string) error {
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	cmd := exec.Command(exe, "--update-ready", marker)
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case err := <-done:
			return fmt.Errorf("replacement exited before readiness (%v)", err)
		case <-ctx.Done():
			killErr := cmd.Process.Kill()
			waitErr := <-done
			return errors.Join(errors.New("replacement did not become ready"), killErr, waitErr)
		case <-ticker.C:
			if value, err := os.ReadFile(marker); err == nil && string(value) == version {
				return nil
			}
		}
	}
}

// ValidateRestart checks that the helper staged this application and version.
func ValidateRestart(target, root, exe, version string) error {
	if !filepath.IsAbs(target) || filepath.Base(target) != "ready" {
		return errors.New("invalid update readiness marker")
	}
	stage := filepath.Dir(target)
	content, err := os.ReadFile(filepath.Join(stage, "plan.json"))
	if err != nil {
		return err
	}
	var plan handoff
	if err := json.Unmarshal(content, &plan); err != nil {
		return err
	}
	spec, err := portableLayout(Platform())
	if err != nil {
		return err
	}
	if !samePath(plan.Stage, stage) || plan.Next != version ||
		!samePath(filepath.Join(plan.Live, spec.executable), exe) ||
		!samePath(filepath.Dir(filepath.Dir(plan.Archive)), filepath.Join(root, "updates")) {
		return errors.New("invalid update restart plan")
	}
	return nil
}

func Ready(version, target string) error {
	if target == "" {
		return nil
	}
	if filepath.Base(target) != "ready" || !strings.HasPrefix(filepath.Base(filepath.Dir(target)), ".codesk-update-") {
		return errors.New("invalid handoff readiness path")
	}
	file, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = io.WriteString(file, version)
	return errors.Join(err, file.Close())
}
