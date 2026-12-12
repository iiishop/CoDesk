package noderuntime

import (
	"cmp"
	"context"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/childproc"
	"golang.org/x/mod/semver"
)

const Minimum = "22.19.0"

type Status struct {
	State   string `json:"state"`
	Path    string `json:"path"`
	Version string `json:"version"`
	Source  string `json:"source"`
}

func supported(version string) bool {
	return semver.IsValid(version) && semver.Prerelease(version) == "" &&
		slices.Contains([]string{"v22", "v24", "v26"}, semver.Major(version)) &&
		semver.Compare(version, "v"+Minimum) >= 0
}

func binary(goos string) string {
	if goos == "windows" {
		return "node.exe"
	}
	return "node"
}

func Probe(ctx context.Context, manual, managed string) Status {
	name := binary(runtime.GOOS)
	system, _ := exec.LookPath(name)
	candidates := []Status{
		{Path: manual, Source: "manual"},
		{Path: filepath.Join(managed, Version, name), Source: "managed"},
		{Path: system, Source: "path"},
	}
	var paths []string
	switch runtime.GOOS {
	case "windows":
		for _, key := range []string{"ProgramW6432", "ProgramFiles", "LOCALAPPDATA"} {
			if dir := os.Getenv(key); dir != "" {
				candidates := filepath.Join(dir, "nodejs", name)
				paths = append(paths, candidates)
			}
		}
	case "darwin":
		paths = []string{"/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"}
	}
	for _, path := range paths {
		candidates = append(candidates, Status{Path: path, Source: "common"})
	}
	fallback := Status{State: "missing"}
	seen := make(map[string]bool)
	for _, candidate := range candidates {
		if !filepath.IsAbs(candidate.Path) || seen[candidate.Path] || ctx.Err() != nil {
			continue
		}
		seen[candidate.Path] = true
		info, err := os.Stat(candidate.Path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		bounded, cancel := context.WithTimeout(ctx, 2*time.Second)
		cmd := childproc.CommandContext(bounded, candidate.Path, "--version")
		cmd.Env = Environment()
		output, err := cmd.Output()
		cancel()
		if err != nil {
			continue
		}
		candidate.Version = strings.TrimSpace(string(output))
		if supported(candidate.Version) {
			candidate.State = "ready"
			return candidate
		}
		if fallback.State == "missing" {
			candidate.State = "incompatible"
			fallback = candidate
		}
	}
	return fallback
}

// Environment omits Node startup injection, user SDK configuration, and provider credentials.
func Environment() []string {
	names := []string{"PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"}
	var allowed []string
	for _, name := range names {
		if value, ok := os.LookupEnv(name); ok {
			allowed = append(allowed, name+"="+value)
		}
	}
	// Node's environment proxy agent reads protocol-specific variables
	// at startup. Supply only missing protocols, never overriding either
	// spelling, and leave bypass matching to the agent.
	fallback := cmp.Or(os.Getenv("all_proxy"), os.Getenv("ALL_PROXY"))
	if u, err := url.Parse(fallback); err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
		fallback = ""
	}
	for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"} {
		lower := strings.ToLower(name)
		upperValue, lowerValue := os.Getenv(name), os.Getenv(lower)
		if lowerValue == "" && upperValue == "" && (name == "HTTP_PROXY" || name == "HTTPS_PROXY") {
			upperValue = fallback
		}
		if upperValue != "" {
			allowed = append(allowed, name+"="+upperValue)
		}
		if lowerValue != "" {
			allowed = append(allowed, lower+"="+lowerValue)
		}
	}
	return allowed
}
