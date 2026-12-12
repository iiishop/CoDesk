package canvas

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/workspace"
)

var queries = map[string]string{
	"openWork":        "SELECT 'work_item',id,revision,title,status FROM work_item WHERE deleted=0 AND status NOT IN ('done','cancelled') ORDER BY updated_at DESC,id",
	"people":          "SELECT 'entity',id,revision,name,kind FROM entity WHERE deleted=0 AND redirect_to IS NULL ORDER BY name,id",
	"documents":       "SELECT 'document',d.id,d.revision,r.title,'' FROM document d JOIN document_revision r ON r.document_id=d.id AND r.revision=d.revision WHERE d.deleted=0 ORDER BY r.recorded_at DESC,d.id",
	"openCommitments": commitments + " ORDER BY due_at='',due_at,id",
	"dueCommitments":  commitments + " AND due_at<>'' AND julianday(due_at)<=julianday('now') ORDER BY due_at,id",
}

const commitments = "SELECT 'commitment',id,revision,body,status FROM commitment WHERE deleted=0 AND status IN ('tentative','agreed')"

type Row struct {
	Ref    workspace.Ref `json:"ref"`
	Title  string        `json:"title"`
	Status string        `json:"status"`
}
type Subscription struct {
	Workspace string `json:"workspace"`
	CanvasID  string `json:"canvasId"`
	Epoch     string `json:"epoch"`
	WidgetID  string `json:"widgetId"`
	WidgetRev int64  `json:"widgetRev"`
	QueryID   string `json:"queryId"`
	RequestID string `json:"requestId"`
}
type Snapshot struct {
	CanvasID       string   `json:"canvasId"`
	ElementID      string   `json:"elementId"`
	SubscriptionID string   `json:"subscriptionId"`
	Epoch          string   `json:"epoch"`
	Seq            int64    `json:"seq"`
	DataRev        int64    `json:"dataRev"`
	Rows           []Row    `json:"rows"`
	Order          []string `json:"order,omitempty"`
	Revoked        bool     `json:"revoked"`
}
type lease struct {
	Subscription
	current Snapshot
	until   time.Time
}
type liveState struct {
	agentState
	gate                 sync.Mutex
	board, epoch, design string
	subscriptions        map[string]*lease
	proposals            map[string]proposal
}

const lifetime = 2 * time.Minute

// Connect once before serving Wails calls. Emit only changed rows plus the authoritative order.
func Connect(s *Service, design string, emit func(Snapshot)) {
	s.design = design
	if s.db == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-s.ctx.Done():
				return
			case <-s.db.Changes():
				time.Sleep(25 * time.Millisecond)
			case <-ticker.C:
			}
			s.gate.Lock()
			for ticket, t := range s.turns {
				if time.Now().After(t.until) {
					delete(s.turns, ticket)
				}
			}
			for ticket, p := range s.proposals {
				if time.Now().After(p.until) {
					delete(s.proposals, ticket)
				}
			}
			for id, l := range s.subscriptions {
				old := l.current
				v, err := s.snapshot(l)
				if err != nil {
					s.drop(id)
					old.Seq++
					old.DataRev++
					old.Revoked = true
					old.Rows = []Row{}
					old.Order = nil
					emit(old)
				} else if v.Seq != old.Seq {
					emit(delta(old, v))
				}
			}
			s.gate.Unlock()
		}
	}()
}

// Event order is the complete ordered key set (empty means clear).
// Snapshot and Subscribe always return complete rows, without an order list.
func delta(before, after Snapshot) Snapshot {
	changed := make([]Row, 0, len(after.Rows))
	for _, r := range after.Rows {
		after.Order = append(after.Order, r.Ref.ID)
		if !slices.Contains(before.Rows, r) {
			changed = append(changed, r)
		}
	}
	after.Rows = changed
	return after
}

func (s *Service) Activate(board string) (string, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	s.turns = map[string]*turn{}
	s.board = ""
	s.epoch = rand.Text()
	s.subscriptions = map[string]*lease{}
	s.proposals = map[string]proposal{}
	if board != "" {
		if err := s.transaction(func(tx *sql.Tx) error { return tx.QueryRow("SELECT id FROM canvas WHERE id=?", board).Scan(&s.board) }); err != nil {
			return "", err
		}
	}
	return s.epoch, nil
}
func (s *Service) drop(id string) {
	delete(s.subscriptions, id)
	for k, p := range s.proposals {
		if p.action.SubscriptionID == id {
			delete(s.proposals, k)
		}
	}
}
func (s *Service) Unsubscribe(id string) {
	s.gate.Lock()
	defer s.gate.Unlock()
	s.drop(id)
}

func (s *Service) readQuery(tx *sql.Tx, l *lease) (out []Row, err error) {
	if l == nil || l.Workspace != "local" || l.CanvasID != s.board || s.board == "" || l.Epoch != s.epoch || !time.Now().Before(l.until) {
		return nil, invalid
	}
	var raw string
	err = tx.QueryRow(`SELECT tree FROM canvas_widget w JOIN canvas_element e ON w.canvas_id=e.canvas_id AND w.element_id=e.id
 WHERE w.canvas_id=? AND w.element_id=? AND w.rev=? AND json_extract(e.body,'$.widgetRev')=w.rev`, s.board, l.WidgetID, l.WidgetRev).Scan(&raw)
	if err != nil {
		return nil, err
	}
	p, err := s.registry(raw)
	if err != nil || !p.queries[l.QueryID] {
		return nil, invalid
	}
	rows, err := tx.Query(queries[l.QueryID] + " LIMIT 20")
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	out = []Row{}
	for rows.Next() {
		var r Row
		if err = rows.Scan(&r.Ref.Kind, &r.Ref.ID, &r.Ref.Revision, &r.Title, &r.Status); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
func (s *Service) snapshot(l *lease) (Snapshot, error) {
	var next []Row
	err := s.transaction(func(tx *sql.Tx) error { var e error; next, e = s.readQuery(tx, l); return e })
	if err != nil {
		return Snapshot{}, err
	}
	if l.current.Seq == 0 || !slices.Equal(l.current.Rows, next) {
		l.current.Seq++
		l.current.DataRev++
		l.current.Rows = next
	}
	return l.current, nil
}
func (s *Service) Subscribe(q Subscription) (Snapshot, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	if !key.MatchString(q.RequestID) || q.Epoch != s.epoch {
		return Snapshot{}, invalid
	}
	for id, l := range s.subscriptions {
		if l.RequestID == q.RequestID {
			if l.Subscription != q {
				return Snapshot{}, invalid
			}
			v, err := s.snapshot(l)
			if err != nil {
				s.drop(id)
			}
			return v, err
		}
	}
	if len(s.subscriptions) >= 128 {
		return Snapshot{}, invalid
	}
	id := rand.Text()
	l := &lease{q, Snapshot{SubscriptionID: id, Epoch: q.Epoch, CanvasID: q.CanvasID, ElementID: q.WidgetID}, time.Now().Add(lifetime)}
	v, err := s.snapshot(l)
	if err == nil {
		s.subscriptions[id] = l
	}
	return v, err
}
func (s *Service) Snapshot(id, epoch string) (Snapshot, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	l := s.subscriptions[id]
	if l == nil || l.Epoch != epoch {
		return Snapshot{}, invalid
	}
	v, err := s.snapshot(l)
	if err != nil {
		s.drop(id)
	} else {
		l.until = time.Now().Add(lifetime)
	}
	return v, err
}
