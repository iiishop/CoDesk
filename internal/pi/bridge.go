package pi

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/childproc"
	"github.com/iiishop/CoDesk/internal/noderuntime"
)

var ErrStaleRevision = errors.New("stale_revision")

type reference struct {
	Capabilities *ChatCapabilities `json:"capabilities,omitempty"`
	PrivateChat  bool              `json:"privateChat,omitempty"`
	Task         string            `json:"task,omitempty"`
	Name         string            `json:"name,omitempty"`
	CallID       string            `json:"toolCallId,omitempty"`
	Args         json.RawMessage   `json:"args,omitempty"`
	Image        string            `json:"image,omitempty"`
	Session      string            `json:"session"`
	Revision     int64             `json:"revision"`
	Epoch        string            `json:"epoch"`
	Model        *ModelConfig      `json:"model,omitempty"`
	Prompt       *Prompt           `json:"prompt,omitempty"`
}

type fault struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type frame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      string          `json:"id"`
	Method  string          `json:"method,omitempty"`
	Params  *reference      `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *fault          `json:"error,omitempty"`
}

type Bridge struct {
	worker  *toolRun
	workers int
	cmd     *exec.Cmd
	stderr  *stderrTail
	input   io.WriteCloser
	done    chan struct{}
	writeMu sync.Mutex
	opMu    sync.Mutex
	mu      sync.Mutex
	waiting map[string]chan frame
	active  map[string]int64
	epoch   string
	checks  map[string]runAuthority
}

func Start(ctx context.Context, node, script, workingDir string) (*Bridge, error) {
	return start(ctx, node, script, workingDir, nil)
}
func start(ctx context.Context, node, script, workingDir string, w *toolRun) (*Bridge, error) {
	if err := os.MkdirAll(workingDir, 0700); err != nil {
		return nil, err
	}
	// Node resolves cwd before applying permission checks (notably /var on
	// macOS). Authorize only the physical task directory, never its parent.
	workingDir, err := filepath.EvalSymlinks(workingDir)
	if err != nil {
		return nil, err
	}
	workingDir, err = filepath.Abs(workingDir)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(script) {
		script = filepath.Join(workingDir, script)
	}
	cmd := childproc.Command(node, script)
	if w != nil {
		// Leave primary host startup diagnostics to Node, including a
		// missing module. Only the restricted worker needs a physical script.
		script, err = filepath.EvalSymlinks(script)
		if err != nil {
			return nil, errors.New("Pi worker script unavailable")
		}
		cmd = childproc.CommandContext(ctx, node, "--permission", "--allow-fs-read="+filepath.Dir(script), "--allow-fs-read="+workingDir, "--allow-fs-write="+workingDir, script, "--tools")
	}
	cmd.Dir = workingDir
	cmd.Env = append(noderuntime.Environment(), "NODE_USE_ENV_PROXY=1")
	if w != nil {
		// Proxy URLs may include credentials. The worker only uses stdio.
		cmd.Env = nil
		for _, name := range []string{"SystemRoot", "WINDIR", "LANG", "LC_ALL"} {
			if v := os.Getenv(name); v != "" {
				cmd.Env = append(cmd.Env, name+"="+v)
			}
		}
	}
	for _, name := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"} {
		cmd.Env = append(cmd.Env, name+"="+workingDir)
	}
	cmd.Env = append(cmd.Env, "PI_CODING_AGENT_DIR="+workingDir)
	tail := new(stderrTail)
	cmd.Stderr = tail
	cmd.WaitDelay = 2 * time.Second
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, err
	}
	b := &Bridge{worker: w, cmd: cmd, stderr: tail, input: in, done: make(chan struct{}), waiting: make(map[string]chan frame),
		active: make(map[string]int64), checks: make(map[string]runAuthority), epoch: rand.Text()}
	go b.read(out)
	if err := b.Ping(ctx); err != nil {
		b.Close()
		return nil, fmt.Errorf("Pi handshake: %w (%s)", err, b.Diagnostic())
	}
	return b, nil
}

func (b *Bridge) Alive() bool {
	select {
	case <-b.done:
		return false
	default:
		return true
	}
}

func (b *Bridge) Close() {
	b.input.Close()
	select {
	case <-b.done:
	case <-time.After(2 * time.Second):
		b.cmd.Process.Kill()
		<-b.done
	}
}

func (b *Bridge) Ping(ctx context.Context) error {
	var handshake struct {
		Tools    bool   `json:"toolsV1"`
		Protocol int    `json:"protocol"`
		SDK      string `json:"sdk"`
	}
	if err := b.call(ctx, "ping", nil, &handshake, nil); err != nil {
		return err
	}
	if b.worker != nil && !handshake.Tools || handshake.Protocol != 2 || handshake.SDK != "pi" {
		return errors.New("unsupported Pi sidecar handshake")
	}
	return nil
}

func (b *Bridge) Open(ctx context.Context, session string, revision int64) error {
	if session == "" || len(session) > 128 || revision < 1 || revision > 1<<53-1 {
		return errors.New("invalid session or revision")
	}
	b.opMu.Lock()
	defer b.opMu.Unlock()
	ref := b.reference(session, revision)
	b.mu.Lock()
	if previous := b.active[session]; previous > revision {
		b.mu.Unlock()
		return ErrStaleRevision
	}
	if _, exists := b.active[session]; !exists && len(b.active) >= 16 {
		b.mu.Unlock()
		return errors.New("session limit reached")
	}
	b.mu.Unlock()
	return b.call(ctx, "session.open", &ref, nil, func() {
		// Node can check the revision as soon as it receives the frame.
		// Once sending begins, missing acknowledgement cannot restore old authority.
		b.mu.Lock()
		b.active[session] = revision
		b.mu.Unlock()
	})
}

func (b *Bridge) Abort(ctx context.Context, session string, revision int64) error {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	ref := b.reference(session, revision)
	if !b.authorized(&ref) {
		return ErrStaleRevision
	}
	return b.call(ctx, "session.abort", &ref, nil, nil)
}

func (b *Bridge) reference(session string, revision int64) reference {
	return reference{Session: session, Revision: revision, Epoch: b.epoch}
}

func (b *Bridge) authorized(ref *reference) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return ref != nil && ref.Epoch == b.epoch && ref.Revision > 0 && b.active[ref.Session] == ref.Revision
}

func (b *Bridge) send(ctx context.Context, message frame, beforeWrite func()) error {
	return b.sendFrame(ctx, message, beforeWrite, false)
}
func (b *Bridge) sendFrame(ctx context.Context, message frame, beforeWrite func(), modelReply bool) error {
	b.writeMu.Lock()
	defer b.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if beforeWrite != nil {
		beforeWrite()
	}
	message.JSONRPC = "2.0"
	data, err := json.Marshal(message)
	if err != nil {
		return err
	}
	limit := maxFrame
	if modelReply || message.Method == "canvas.run.v1" {
		limit = 2 << 20
	}
	if len(data) > limit {
		return errors.New("Pi sidecar request exceeds the frame limit")
	}
	_, err = b.input.Write(append(data, '\n'))
	return err
}

func (b *Bridge) read(out io.Reader) {
	defer close(b.done)
	// EOF can precede process termination on Windows. Preserve the actual
	// exit status but still reap a malformed or hung peer.
	defer func() {
		kill := time.AfterFunc(time.Second, func() { b.cmd.Process.Kill() })
		b.cmd.Wait()
		kill.Stop()
	}()
	scanner := bufio.NewScanner(out)
	scanner.Buffer(make([]byte, 8192), maxFrame+1)
	for scanner.Scan() {
		var response frame
		if json.Unmarshal(scanner.Bytes(), &response) != nil || response.JSONRPC != "2.0" {
			return
		}
		if b.worker != nil && response.Method != "" {
			if err := b.worker.respond(b, response); err != nil {
				b.worker.stop(err)
				return
			}
			continue
		}
		switch response.Method {
		case "":
			b.mu.Lock()
			waiter := b.waiting[response.ID]
			delete(b.waiting, response.ID)
			b.mu.Unlock()
			if waiter != nil {
				waiter <- response
			}
		case "revision.check", "model.check":
			var allowed bool
			if response.Method == "model.check" {
				allowed = b.authorizeRun(response.Params)
			} else {
				allowed = b.authorized(response.Params)
			}
			result, _ := json.Marshal(allowed)
			if b.send(context.Background(), frame{ID: response.ID, Result: result}, nil) != nil {
				return
			}
		default:
			if b.send(context.Background(), frame{ID: response.ID, Error: &fault{Code: -32601, Message: "unsupported capability"}}, nil) != nil {
				return
			}
		}
	}
}

func (b *Bridge) call(ctx context.Context, method string, params *reference, result any, beforeWrite func()) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	id := rand.Text()
	waiter := make(chan frame, 1)
	b.mu.Lock()
	b.waiting[id] = waiter
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		delete(b.waiting, id)
		b.mu.Unlock()
	}()
	if err := b.send(ctx, frame{ID: id, Method: method, Params: params}, beforeWrite); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-b.done:
		return errors.New("Pi sidecar disconnected")
	case response := <-waiter:
		if response.Error != nil {
			if method == "ping" {
				return errors.New("Pi rejected handshake")
			}
			if response.Error.Code == -32001 {
				return ErrStaleRevision
			}
			if method == "tools.run.v1" {
				switch response.Error.Code {
				case -32002:
					return errOutput
				case -32003:
					return errSSE
				}
			}
			// A model.test error reply proves the host was reachable. Keep
			// provider failures distinct from the local disconnect path.
			if method == "model.test" {
				return errors.New(response.Error.Message)
			}
			return fmt.Errorf("Pi sidecar: %s", response.Error.Message)
		}
		if result != nil {
			return json.Unmarshal(response.Result, result)
		}
		return nil
	}
}
