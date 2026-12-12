package multica

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type Config struct {
	Path      string `json:"path"`
	Workspace string `json:"workspace"`
	Project   string `json:"project"`
}

var uuid = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

func (c Config) valid() bool {
	return (c.Path == "" || filepath.IsAbs(c.Path)) && uuid.MatchString(c.Workspace) && uuid.MatchString(c.Project)
}

var unavailable = errors.New("multica_unavailable")
var invalid = errors.New("invalid_multica_response")

// Only decoded allowlisted fields cross the CLI boundary. Never surface process
// errors, stderr, arbitrary response bodies, or inherited credentials.
func (c Config) call(ctx context.Context, dir string, out any, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	path := c.Path
	if path == "" {
		path = "multica"
	}
	cmd := exec.CommandContext(ctx, path, append(args, "--output", "json")...)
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
func (s *Service) Probe(c Config) error {
	if !c.valid() {
		return errors.New("invalid_multica_config")
	}
	var w struct{ ID string }
	if e := c.call(s.ctx, "", &w, "workspace", "get"); e != nil {
		return e
	}
	if w.ID != c.Workspace {
		return errors.New("workspace_mismatch")
	}
	var p struct {
		ID        string
		Workspace string `json:"workspace_id"`
	}
	if e := c.call(s.ctx, "", &p, "project", "get", c.Project); e != nil {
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

func (a Execution) description() string {
	return a.Request.Description + "\n\n" + marker(a.OperationID)
}
func (a Execution) matches(r remote) bool {
	normalize := func(v string) string { return strings.TrimSpace(strings.ReplaceAll(v, "\r\n", "\n")) }
	return r.matches(a.Target) && normalize(r.Description) == normalize(a.description())
}
func (s *Service) submit(a *Execution) (r remote, err error) {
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
	if e = os.WriteFile(filepath.Join(dir, name), []byte(a.description()), 0600); e != nil {
		return r, errors.New("dispatch_write_failed")
	}
	args := []string{"issue", "create", "--title", d.Title, "--description-file", name, "--project", d.Project}
	if d.Assignee != "" {
		args = append(args, "--assignee-id", d.Assignee)
	}
	if err = s.reserve(a); err != nil {
		return r, err
	}
	err = a.Target.call(s.ctx, dir, &r, args...)
	return
}
func (s *Service) find(a Execution) (remote, error) {
	var result struct{ Issues []remote }
	c := a.Target
	if e := c.call(s.ctx, "", &result, "issue", "search", a.OperationID, "--project", c.Project, "--include-closed", "--limit", "100"); e != nil {
		return remote{}, e
	}
	var found remote
	for _, r := range result.Issues {
		if a.matches(r) {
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

type Attachment struct {
	ID          string `json:"id"`
	Filename    string `json:"filename"`
	Size        int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
}
type Comment struct {
	ID          string       `json:"id"`
	Content     string       `json:"content"`
	Created     string       `json:"created_at"`
	Revision    int64        `json:"revision"`
	Attachments []Attachment `json:"attachments"`
}
type Run struct {
	ID        string `json:"id"`
	Issue     string `json:"issue_id"`
	Status    string `json:"status"`
	Created   string `json:"created_at"`
	Completed string `json:"completed_at"`
}
type PR struct {
	ID     string `json:"id"`
	URL    string `json:"html_url"`
	State  string `json:"state"`
	Merged string `json:"merged_at"`
}
type Snapshot struct {
	Status      string       `json:"status"`
	Revision    int64        `json:"revision"`
	Comments    []Comment    `json:"comments"`
	Attachments []Attachment `json:"attachments"`
	Runs        []Run        `json:"runs"`
	PRs         []PR         `json:"prs"`
}

func (s *Service) fetch(a Execution) (Snapshot, error) {
	var r remote
	var x Snapshot
	id, c := a.IssueID, a.Target
	if e := c.call(s.ctx, "", &r, "issue", "get", id); e != nil {
		return x, e
	}
	if !r.matches(c) || r.ID != id || r.Status == "" || r.Revision < a.Snapshot.Revision {
		return x, invalid
	}
	x.Status, x.Revision, x.Attachments = r.Status, r.Revision, r.Attachments
	if e := c.call(s.ctx, "", &x.Comments, "issue", "comment", "list", id, "--recent", "10", "--full"); e != nil {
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
	if e := c.call(s.ctx, "", &x.Runs, "issue", "runs", id); e != nil {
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
	if e := c.call(s.ctx, "", &links, "issue", "pull-requests", id); e != nil {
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
