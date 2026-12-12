package canvas

import (
	"database/sql"

	"github.com/iiishop/CoDesk/internal/modelconfig"
)

// Reserve generated IDs so stripping an anchor cannot bypass Accept via Apply.
const proposalPrefix = "agent_proposal_"

type Acceptance struct {
	OpID         string      `json:"opId"`
	CanvasID     string      `json:"canvasId"`
	BaseRevision int64       `json:"baseRevision"`
	HostEpoch    string      `json:"hostEpoch"`
	Items        []Retention `json:"items"`
}
type Retention struct {
	TicketID        string   `json:"ticketId"`
	KeepProposalIDs []string `json:"keepProposalIds"`
}

// Receipt lookup precedes ephemeral authorization so even a lost response
// followed by a restart can be retried without replaying the edit.
func (s *Service) Accept(a Acceptance) (int64, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	// Resolve the host before taking the database connection (desktop lock order).
	host := s.runtime()
	c := Command{CanvasID: a.CanvasID, OpID: a.OpID, BaseRevision: a.BaseRevision, Action: "edit"}
	rev, err := s.apply(c, a, func(tx *sql.Tx, c *Command) error {
		if len(a.Items) == 0 || len(a.Items) > 24 {
			return invalid
		}
		opts, has, target, err := modelconfig.TargetTx(tx)
		if err != nil {
			return err
		}
		seen := map[string]bool{}
		kept := map[string]bool{}
		for _, item := range a.Items {
			t := s.turns[item.TicketID]
			if seen[item.TicketID] || !s.active(t, host) || !t.matches(opts, has, target) || t.hostEpoch != a.HostEpoch {
				return invalid
			}
			if t.q.CanvasID != a.CanvasID || t.q.BaseRevision != a.BaseRevision || len(t.result) == 0 || len(item.KeepProposalIDs) > len(t.result) {
				return invalid
			}
			seen[item.TicketID] = true
			if err := verify(tx, t.q, t.frame); err != nil {
				return err
			}
			authorized := make(map[string]Element, len(t.result))
			for _, e := range t.result {
				authorized[e.ID] = e
			}
			for _, id := range item.KeepProposalIDs {
				e, ok := authorized[id]
				if !ok || kept[id] {
					return invalid
				}
				kept[id] = true
				c.Put = append(c.Put, e)
			}
		}
		if len(c.Put) == 0 {
			return invalid
		}
		return nil
	})
	if err == nil {
		for _, item := range a.Items {
			delete(s.turns, item.TicketID)
		}
	}
	return rev, err
}
