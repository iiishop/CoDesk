package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/desktop"
	"github.com/iiishop/CoDesk/internal/update"
	"github.com/wailsapp/wails/v3/pkg/application"
)

//go:embed all:frontend/dist
var assets embed.FS

//go:embed VERSION
var versionFile string

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	var updateReady string
	smoke := false
	switch {
	case len(os.Args) == 3 && os.Args[1] == "--apply-update":
		return update.Apply(os.Args[2])
	case len(os.Args) == 3 && os.Args[1] == "--update-ready":
		updateReady = os.Args[2]
	case len(os.Args) == 2 && os.Args[1] == "--smoke-ui":
		smoke = true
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
	ready := func() error { return update.Ready(version, updateReady) }
	if smoke {
		ready = func() error { close(smokeReady); return nil }
	}
	service, start, stop := desktop.New(context.Background(), root, sidecar, version, func() { app.Quit() }, ready)
	defer stop()
	options := application.Options{
		Name:     "CoDesk",
		Services: []application.Service{application.NewService(service)},
		Assets:   application.AssetOptions{Handler: application.AssetFileServerFS(assets)},
		Mac:      application.MacOptions{ApplicationShouldTerminateAfterLastWindowClosed: true},
		Windows:  application.WindowsOptions{WebviewUserDataPath: filepath.Join(root, "webview")},
	}
	if !smoke {
		options.SingleInstance = &application.SingleInstanceOptions{UniqueID: "com.iiishop.codesk"}
	}
	app = application.New(options)
	app.Window.NewWithOptions(application.WebviewWindowOptions{Title: "CoDesk", Width: 1000, Height: 680, URL: "/"})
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
