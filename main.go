package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/canvas"
	"github.com/iiishop/CoDesk/internal/desktop"
	"github.com/iiishop/CoDesk/internal/skills"
	"github.com/iiishop/CoDesk/internal/update"
	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed all:frontend/dist
var assets embed.FS

//go:embed VERSION
var versionFile string

//go:embed DESIGN.md
var design string

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	var updateReady string
	smoke := false
	switch {
	case runtime.GOOS == "windows" && len(os.Args) == 2 && os.Args[1] == "--tray-helper":
		return desktop.TrayHelper()
	case len(os.Args) == 3 && os.Args[1] == "--apply-update":
		return update.Apply(os.Args[2])
	case len(os.Args) == 3 && os.Args[1] == "--update-ready":
		updateReady = os.Args[2]
	case len(os.Args) == 2 && os.Args[1] == "--smoke-ui":
		smoke = true
	}
	if err := skills.Verify(); err != nil {
		return err
	}
	version := strings.TrimSpace(versionFile)
	if err := checkWebView(); err != nil {
		return err
	}
	root, err := dataRoot()
	if err != nil {
		return err
	}
	if smoke {
		root, err = os.MkdirTemp("", "codesk-ui-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(root)
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	exe, err = filepath.EvalSymlinks(exe)
	if err != nil {
		return err
	}
	var guard *os.File
	defer func() {
		if guard != nil {
			if err := guard.Close(); err != nil {
				log.Printf("workspace lock release: %v", err)
			}
		}
	}()
	if updateReady == "" {
		guard, err = update.Guard(root, true)
	} else {
		err = update.ValidateRestart(updateReady, root, exe, version)
	}
	if err != nil {
		return err
	}
	sidecar := filepath.Join(filepath.Dir(exe), "sidecar", "host.mjs")
	if runtime.GOOS == "darwin" {
		sidecar = filepath.Join(filepath.Dir(exe), "..", "Resources", "sidecar", "host.mjs")
	}
	if _, err := os.Stat(sidecar); err != nil && update.Platform() == "" {
		sidecar, _ = filepath.Abs("sidecar/host.mjs")
	} else if err != nil && !strings.HasSuffix(filepath.Dir(filepath.Dir(filepath.Dir(exe))), ".app") {
		if local, e := filepath.Abs("sidecar/host.mjs"); e == nil {
			sidecar = local
		}
	}
	var app *application.App
	smokeReady := make(chan struct{})
	ready := func() error {
		if updateReady == "" {
			return nil
		}
		if err := update.Ready(version, updateReady); err != nil {
			return err
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			nextGuard, err := update.Guard(root, true)
			if !errors.Is(err, update.ErrWorkspaceBusy) || time.Now().After(deadline) {
				guard = nextGuard
				return err
			}
			time.Sleep(50 * time.Millisecond)
		}
	}
	if smoke {
		ready = func() error { close(smokeReady); return nil }
	}
	var host *desktop.Host
	service, local, agent, boards, start, stop := desktop.New(context.Background(), root, sidecar, version, func() { host.Quit() }, ready)
	defer stop()
	host = desktop.NewHost(service, local)
	defer host.Close()
	options := application.Options{
		Name: "CoDesk",
		// Wails debug logging includes binding arguments such as API keys.
		Logger:   slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn})),
		Services: []application.Service{application.NewService(service), application.NewService(local), application.NewService(agent), application.NewService(boards)},
		Assets:   application.AssetOptions{Handler: application.AssetFileServerFS(assets)},
		Mac:      application.MacOptions{ApplicationShouldTerminateAfterLastWindowClosed: true},
		Windows:  application.WindowsOptions{WebviewUserDataPath: filepath.Join(root, "webview")},
	}
	if !smoke {
		options.SingleInstance = &application.SingleInstanceOptions{UniqueID: "com.iiishop.codesk"}
	}
	host.Configure(&options, smoke)
	app = application.New(options)
	canvas.Connect(boards, design, func(v canvas.Snapshot) { app.Event.Emit("codesk:widget", v) })
	window := app.Window.NewWithOptions(application.WebviewWindowOptions{Title: "CoDesk", Width: 1000, Height: 680, URL: "/"})
	host.Attach(app, window, smoke)
	start(smoke)
	if smoke {
		timer := time.AfterFunc(30*time.Second, func() { app.Quit() })
		defer timer.Stop()
		go func() {
			<-smokeReady
			app.Quit()
		}()
	}
	if err := app.Run(); err != nil {
		return err
	}
	if smoke {
		select {
		case <-smokeReady:
			fmt.Println("CoDesk WebView, Wails bindings, SQLite and FTS5 ready without Node")
		default:
			return errors.New("desktop frontend did not report readiness")
		}
	}
	return nil
}

func dataRoot() (string, error) {
	if runtime.GOOS == "windows" {
		if local := os.Getenv("LOCALAPPDATA"); filepath.IsAbs(local) {
			return filepath.Join(local, "CoDesk"), nil
		}
	}
	root, err := os.UserConfigDir()
	return filepath.Join(root, "CoDesk"), err
}
