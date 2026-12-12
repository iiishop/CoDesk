package multica

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/childproc"
	"github.com/iiishop/CoDesk/internal/connector"
)

type Config = connector.Config
type Dispatch = connector.Dispatch
type Execution = connector.Execution
type Snapshot = connector.Snapshot
type Attachment = connector.Attachment
type PR = connector.PR

type Adapter struct{ ctx context.Context }

func New(ctx context.Context) *Adapter { return &Adapter{ctx} }
func (*Adapter) Metadata() connector.Metadata {
	return connector.Metadata{ProviderID: "multica", DisplayName: "Multica", Capabilities: []string{connector.DispatchWork, connector.SyncItems, connector.EmitEvents}, Development: true, IDFormat: "uuid"}
}
func (*Adapter) ValidDispatch(d Dispatch) bool {
	return uuid.MatchString(d.Project) && (d.Assignee == "" || uuid.MatchString(d.Assignee))
}

var uuid = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

func (*Adapter) Valid(c Config) bool {
	return (c.Path == "" || filepath.IsAbs(c.Path)) && uuid.MatchString(c.Workspace) && uuid.MatchString(c.Project)
}

var unavailable = errors.New("multica_unavailable")
var invalid = errors.New("invalid_multica_response")

// Only decoded allowlisted fields cross the CLI boundary. Never surface process
// errors, stderr, arbitrary response bodies, or inherited credentials.
func call(c Config, ctx context.Context, dir string, out any, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	path := c.Path
	if path == "" {
		path = "multica"
	}
	cmd := childproc.CommandContext(ctx, path, append(args, "--output", "json")...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "MULTICA_WORKSPACE_ID="+c.Workspace)
	cmd.WaitDelay = time.Second
	b, e := cmd.Output()
	if e != nil {
		return unavailable
	}
	if strings.TrimSpace(string(b)) == "null" || json.Unmarshal(b, out) != nil {
		return invalid
	}
	return nil
}
func (s *Adapter) Probe(c Config) error {
	if !s.Valid(c) {
		return errors.New("invalid_multica_config")
	}
	var w struct{ ID string }
	if e := call(c, s.ctx, "", &w, "workspace", "get"); e != nil {
		return e
	}
	if w.ID != c.Workspace {
		return errors.New("workspace_mismatch")
	}
	var p struct {
		ID        string
		Workspace string `json:"workspace_id"`
	}
	if e := call(c, s.ctx, "", &p, "project", "get", c.Project); e != nil {
		return e
	}
	if p.ID != c.Project || p.Workspace != c.Workspace {
		return errors.New("project_mismatch")
	}
	return nil
}

type remote struct {
	ID, Identifier, Description, Status string
	Revision                            int64
	Workspace                           string `json:"workspace_id"`
	Project                             string `json:"project_id"`
	Attachments                         []Attachment
}

func (r remote) matches(c Config) bool {
	return uuid.MatchString(r.ID) && r.Identifier != "" && r.Project == c.Project && r.Workspace == c.Workspace
}
func marker(id string) string { return "CoDesk operationId=" + id }

func description(a Execution) string {
	return a.Request.Description + "\n\n" + marker(a.OperationID)
}
func matches(a Execution, r remote) bool {
	normalize := func(v string) string { return strings.TrimSpace(strings.ReplaceAll(v, "\r\n", "\n")) }
	return r.matches(a.Target) && normalize(r.Description) == normalize(description(a))
}
func (s *Adapter) submit(a Execution, reserve func() error) (r remote, err error) {
	dir, e := os.MkdirTemp("", "codesk-dispatch-")
	if e != nil {
		return r, errors.New("dispatch_temp_failed")
	}
	defer func() {
		if e := os.RemoveAll(dir); e != nil {
			err = errors.Join(err, errors.New("dispatch_cleanup_failed"))
		}
	}()
	name := "description.txt"
	d := a.Request
	if e = os.WriteFile(filepath.Join(dir, name), []byte(description(a)), 0600); e != nil {
		return r, errors.New("dispatch_write_failed")
	}
	args := []string{"issue", "create", "--title", d.Title, "--description-file", name, "--project", d.Project}
	if d.Assignee != "" {
		args = append(args, "--assignee-id", d.Assignee)
	}
	if err = reserve(); err != nil {
		return r, err
	}
	err = call(a.Target, s.ctx, dir, &r, args...)
	return
}
func (s *Adapter) find(a Execution) (remote, error) {
	var result struct{ Issues []remote }
	c := a.Target
	if e := call(c, s.ctx, "", &result, "issue", "search", a.OperationID, "--project", c.Project, "--include-closed", "--limit", "100"); e != nil {
		return remote{}, e
	}
	var found remote
	for _, r := range result.Issues {
		if matches(a, r) {
			if found.ID != "" {
				return remote{}, errors.New("ambiguous_submission")
			}
			found = r
		}
	}
	if found.ID == "" || len(result.Issues) >= 100 {
		return remote{}, errors.New("submission_unknown")
	}
	return found, nil
}

func (s *Adapter) Fetch(a Execution) (Snapshot, error) {
	var r remote
	var x Snapshot
	id, c := a.IssueID, a.Target
	if e := call(c, s.ctx, "", &r, "issue", "get", id); e != nil {
		return x, e
	}
	if !r.matches(c) || r.ID != id || r.Status == "" || r.Revision < a.Snapshot.Revision {
		return x, invalid
	}
	x.Status, x.Revision, x.Attachments = r.Status, r.Revision, r.Attachments
	if e := call(c, s.ctx, "", &x.Comments, "issue", "comment", "list", id, "--recent", "10", "--full"); e != nil {
		return x, e
	}
	for i, v := range x.Comments {
		if v.ID == "" {
			return x, invalid
		}
		if text := []rune(v.Content); len(text) > 240 {
			x.Comments[i].Content = string(text[:240]) + "…"
		}
	}
	if e := call(c, s.ctx, "", &x.Runs, "issue", "runs", id); e != nil {
		return x, e
	}
	for _, v := range x.Runs {
		if v.ID == "" || v.Issue != id || v.Status == "" {
			return x, invalid
		}
	}
	var links struct {
		PRs []PR `json:"pull_requests"`
	}
	if e := call(c, s.ctx, "", &links, "issue", "pull-requests", id); e != nil {
		return x, e
	}
	if links.PRs == nil {
		return x, invalid
	}
	for _, p := range links.PRs {
		if p.ID == "" || !strings.HasPrefix(p.URL, "https://") {
			return x, invalid
		}
	}
	x.PRs = links.PRs
	return x, nil
}

func link(a Execution, r remote, err error) (connector.Link, error) {
	if err != nil {
		return connector.Link{}, err
	}
	if !matches(a, r) {
		return connector.Link{}, invalid
	}
	return connector.Link{ID: r.ID, Identifier: r.Identifier}, nil
}
func (s *Adapter) Submit(a Execution, reserve func() error) (connector.Link, error) {
	r, err := s.submit(a, reserve)
	return link(a, r, err)
}
func (s *Adapter) Find(a Execution) (connector.Link, error) {
	r, err := s.find(a)
	return link(a, r, err)
}
