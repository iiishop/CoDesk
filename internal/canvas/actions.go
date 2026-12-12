package canvas

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"time"

	"github.com/iiishop/CoDesk/internal/workitem"
	"github.com/iiishop/CoDesk/internal/workspace"
)

type Params struct {
	Status string `json:"status"`
}
type Action struct {
	SubscriptionID   string        `json:"subscriptionId"`
	Epoch            string        `json:"epoch"`
	ActionID         string        `json:"actionId"`
	TargetRef        workspace.Ref `json:"targetRef"`
	ExpectedRevision int64         `json:"expectedRevision"`
	RequestID        string        `json:"requestId"`
	Params           Params        `json:"params"`
}
type Difference struct {
	Ticket string `json:"ticket"`
	Before Row    `json:"before"`
	After  string `json:"after"`
}
type proposal struct {
	action Action
	diff   Difference
	until  time.Time
}

func (s *Service) target(tx *sql.Tx, a Action) (Row, error) {
	l := s.subscriptions[a.SubscriptionID]
	if l == nil || l.QueryID != "openWork" || a.Epoch != s.epoch || a.ActionID != "complete" || a.Params.Status != "done" || !key.MatchString(a.RequestID) || a.ExpectedRevision != a.TargetRef.Revision {
		return Row{}, invalid
	}
	rows, err := s.readQuery(tx, l)
	if err != nil {
		return Row{}, err
	}
	var raw string
	if err = tx.QueryRow("SELECT tree FROM canvas_widget WHERE canvas_id=? AND element_id=? AND rev=?", s.board, l.WidgetID, l.WidgetRev).Scan(&raw); err != nil {
		return Row{}, err
	}
	p, err := s.registry(raw)
	if err != nil || !p.complete {
		return Row{}, invalid
	}
	for _, r := range rows {
		if r.Ref == a.TargetRef {
			return r, nil
		}
	}
	return Row{}, workspace.ErrConflict
}
func (s *Service) ProposeAction(a Action) (Difference, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	var r Row
	err := s.transaction(func(tx *sql.Tx) error {
		var used bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM canvas_action WHERE request_id=?)", a.RequestID).Scan(&used); err != nil {
			return err
		}
		if used {
			return invalid
		}
		var e error
		r, e = s.target(tx, a)
		return e
	})
	if err != nil {
		return Difference{}, err
	}
	for _, p := range s.proposals {
		if p.action.RequestID == a.RequestID {
			if p.action != a || time.Now().After(p.until) {
				return Difference{}, invalid
			}
			return p.diff, nil
		}
	}
	if len(s.proposals) >= 64 {
		return Difference{}, invalid
	}
	d := Difference{rand.Text(), r, "done"}
	s.proposals[d.Ticket] = proposal{a, d, time.Now().Add(lifetime)}
	return d, nil
}
func (s *Service) ConfirmAction(ticket string, confirmed bool) error {
	s.gate.Lock()
	defer s.gate.Unlock()
	p, ok := s.proposals[ticket]
	if !confirmed {
		delete(s.proposals, ticket)
		return nil
	}
	err := s.transaction(func(tx *sql.Tx) error {
		var receipt string
		err := tx.QueryRow("SELECT request_id FROM canvas_action WHERE ticket=?", ticket).Scan(&receipt)
		if err == nil {
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if !ok || !time.Now().Before(p.until) {
			return invalid
		}
		a := p.action
		r, err := s.target(tx, a)
		if err != nil {
			return err
		}
		if r != p.diff.Before {
			return workspace.ErrConflict
		}
		if err = workitem.Complete(tx, a.TargetRef); err != nil {
			return err
		}
		_, err = tx.Exec("INSERT INTO canvas_action VALUES(?,?,?,?)", a.RequestID, ticket, r.Ref.ID, r.Ref.Revision)
		return err
	})
	if err == nil {
		delete(s.proposals, ticket)
		s.db.Changed()
	}
	return err
}
