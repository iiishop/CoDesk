package pi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestSidecarHandshakeIsolationAbortAndStaleRevision(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal("install Node for the sidecar integration test:", err)
	}
	script, _ := filepath.Abs("../../sidecar/host.mjs")
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	b, err := Start(ctx, node, script, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if err := b.Open(ctx, "alpha", 1); err != nil {
		t.Fatal(err)
	}
	if err := b.Open(ctx, "bravo", 1); err != nil {
		t.Fatal(err)
	}
	cancelled, cancelOpen := context.WithCancel(ctx)
	cancelOpen()
	if err := b.Open(cancelled, "alpha", 2); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled open returned %v", err)
	}
	if err := b.Abort(ctx, "alpha", 1); err != nil {
		t.Fatalf("unable to abort unchanged sidecar session: %v", err)
	}
	if err := b.Open(ctx, "alpha", 2); err != nil {
		t.Fatal(err)
	}
	if err := b.Abort(ctx, "alpha", 1); !errors.Is(err, ErrStaleRevision) {
		t.Fatalf("stale revision got %v", err)
	}
	if err := b.Abort(ctx, "alpha", 2); err != nil {
		t.Fatal(err)
	}
	if err := b.Abort(ctx, "bravo", 1); err != nil {
		t.Fatal("other session was affected:", err)
	}
}

func TestOpenDoesNotRestoreOldRevisionAfterSend(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	b := &Bridge{
		done: make(chan struct{}), waiting: make(map[string]chan frame),
		active: map[string]int64{"alpha": 1}, epoch: "test",
	}
	b.input = &rpcWriteObserver{write: func(data []byte) (int, error) {
		var request frame
		if err := json.Unmarshal(data, &request); err != nil ||
			request.Method != "session.open" || request.Params == nil ||
			request.Params.Session != "alpha" || request.Params.Revision != 2 ||
			!b.authorized(request.Params) {
			t.Fatalf("the sent request must be authorized: %+v, %v", request, err)
		}
		cancel()
		return len(data), nil
	}}
	if err := b.Open(ctx, "alpha", 2); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation while waiting for acknowledgement, got %v", err)
	}
	if err := b.Abort(context.Background(), "alpha", 1); !errors.Is(err, ErrStaleRevision) {
		t.Fatalf("previous revision was restored after send: %v", err)
	}
}

type rpcWriteObserver struct {
	io.WriteCloser
	write func([]byte) (int, error)
}

func (w *rpcWriteObserver) Write(data []byte) (int, error) { return w.write(data) }
