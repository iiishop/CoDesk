package pi

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/iiishop/CoDesk/internal/noderuntime"
)

func TestOfficialNodeConnectsPi(t *testing.T) {
	if (runtime.GOOS != "windows" || runtime.GOARCH != "amd64") && (runtime.GOOS != "darwin" || runtime.GOARCH != "arm64") {
		t.Skip("official managed archives target Windows x64 and macOS arm64")
	}
	if os.Getenv("CODESK_TEST_OFFICIAL_NODE") != "1" {
		t.Skip("official download is enabled by native packaging jobs")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	root := t.TempDir()
	client := &http.Client{Timeout: 2 * time.Minute}
	err := noderuntime.Install(ctx, client, root, nil)
	if err != nil {
		t.Fatal(err)
	}
	node := noderuntime.Probe(ctx, "", root)
	if node.State != "ready" || node.Source != "managed" || node.Version != noderuntime.Version {
		t.Fatalf("%+v", node)
	}
	script, err := filepath.Abs("../../sidecar/host.mjs")
	if err != nil {
		t.Fatal(err)
	}
	bridge, err := Start(ctx, node.Path, script, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()
	t.Logf("Official %s archive passed SHA-256, private install, and Pi SDK heartbeat", node.Version)
}
