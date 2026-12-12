package localipc

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/iiishop/CoDesk/internal/store"
	"github.com/iiishop/CoDesk/internal/update"
	"github.com/iiishop/CoDesk/internal/workspace"
)

func Root() (string, error) {
	if runtime.GOOS == "windows" {
		if p := os.Getenv("LOCALAPPDATA"); filepath.IsAbs(p) {
			return filepath.Join(p, "CoDesk"), nil
		}
	}
	root, e := os.UserConfigDir()
	return filepath.Join(root, "CoDesk"), e
}

type Request struct {
	V         int             `json:"v"`
	ID        string          `json:"requestId"`
	Workspace string          `json:"workspace"`
	Args      []string        `json:"args"`
	Body      json.RawMessage `json:"body,omitempty"`
}
type Failure struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
	Details   any    `json:"details"`
}
type Reply struct {
	V      int      `json:"v"`
	ID     string   `json:"requestId"`
	OK     bool     `json:"ok"`
	Data   any      `json:"data"`
	Error  *Failure `json:"error"`
	Cursor any      `json:"nextCursor"`
}

func (r Reply) Exit() int {
	if r.OK {
		return 0
	}
	if r.Error == nil {
		return 1
	}
	switch r.Error.Code {
	case "INVALID":
		return 2
	case "DENIED":
		return 3
	case "CONFLICT":
		return 4
	case "OWNER_BUSY":
		return 5
	}
	return 1
}
func Fail(id, code string) Reply {
	return Reply{V: 1, ID: id, Error: &Failure{code, code, code == "OWNER_BUSY", nil}}
}
func run(s *workspace.Service, db *store.DB, q Request) (any, error) {
	a := q.Args
	if len(a) == 0 || len(a) > 4 {
		return nil, invalid
	}
	if len(a) == 2 && len(q.Body) > 0 {
		switch action := strings.Join(a, " "); action {
		case "proposal begin", "proposal stage", "proposal submit", "draft save":
			var stage workspace.StageRequest
			d := json.NewDecoder(bytes.NewReader(q.Body))
			d.DisallowUnknownFields()
			if d.Decode(&stage) != nil || d.Decode(new(any)) != io.EOF {
				return nil, invalid
			}
			return s.Stage(action, stage)
		}
	}
	if len(q.Body) != 0 {
		return nil, denied
	}
	if len(a) == 2 {
		switch a[0] {
		case "search":
			return s.Search(a[1])
		case "recall":
			return s.Recall(a[1])
		case "folder":
			if a[1] == "list" {
				var raw string
				e := db.QueryRow(`SELECT json_group_array(json_object('kind',kind,'id',id,'parent',parent,'name',name,'rev',rev,'doc',doc)) FROM (
 SELECT 'folder' kind,id,parent,name,rev,NULL doc FROM folder UNION ALL SELECT 'entry',e.id,e.folder,e.alias,e.rev,e.doc FROM entry e JOIN document d ON d.id=e.doc WHERE d.deleted=0 ORDER BY kind,id LIMIT 1000)`).Scan(&raw)
				return json.RawMessage(raw), e
			}
		}
	}
	if len(a) == 4 && a[0] == "source" && a[1] == "read" && a[2] == "--chunk" {
		return s.Source(a[3])
	}
	if len(a) == 3 {
		switch a[0] + " " + a[1] {
		case "entity get":
			return s.ResolveEntity(a[2])
		case "type suggest":
			return s.SuggestType(a[2])
		case "record history":
			return s.RecordHistory(a[2])
		case "proposal show":
			return s.ShowBatch(a[2])
		}
	}
	return nil, denied
}

var invalid = errors.New("invalid command")
var denied = errors.New("denied")

func dispatch(s *workspace.Service, db *store.DB, q Request) Reply {
	if q.V != 1 || q.Workspace != "local" || q.ID == "" {
		return Fail(q.ID, "DENIED")
	}
	data, e := run(s, db, q)
	switch {
	case e == nil:
		return Reply{V: 1, ID: q.ID, OK: true, Data: data}
	case errors.Is(e, store.ErrBusy):
		return Fail(q.ID, "OWNER_BUSY")
	case errors.Is(e, workspace.ErrConflict):
		return Fail(q.ID, "CONFLICT")
	case errors.Is(e, denied):
		return Fail(q.ID, "DENIED")
	case errors.Is(e, invalid):
		return Fail(q.ID, "INVALID")
	default:
		return Fail(q.ID, "FAILED")
	}
}
func Call(ctx context.Context, root string, q Request) (out Reply) {
	if q.ID == "" {
		q.ID = rand.Text()
	}
	if q.Workspace != "local" || q.V != 1 {
		return Fail(q.ID, "DENIED")
	}
	key, e := pair(root, false)
	if e != nil {
		return Fail(q.ID, "DENIED")
	}
	gate, e := update.Guard(root, true)
	if errors.Is(e, update.ErrWorkspaceBusy) {
		r, e := proxy(root, key, q)
		if e != nil {
			return Fail(q.ID, "OWNER_BUSY")
		}
		return r
	}
	if e != nil {
		return Fail(q.ID, "FAILED")
	}
	defer func() {
		if gate.Close() != nil {
			out = Fail(q.ID, "FAILED")
		}
	}()
	db, e := store.OpenOffline(ctx, filepath.Join(root, store.Filename))
	if e != nil {
		return Fail(q.ID, "OWNER_BUSY")
	}
	defer func() {
		if db.Close() != nil {
			out = Fail(q.ID, "FAILED")
		}
	}()
	return dispatch(workspace.New(ctx, db), db, q)
}
