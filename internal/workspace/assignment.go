package workspace

import "github.com/iiishop/CoDesk/internal/access"

type AssignmentSource struct {
	MessageID string `json:"messageId"`
	Task      string `json:"task"`
	Body      string `json:"body"`
	At        string `json:"at"`
	Zone      string `json:"zone"`
	Intent    string `json:"intent"`
}
type AssignmentRole struct {
	Role       string `json:"role"`
	Name       string `json:"name"`
	Entity     *Ref   `json:"entity"`
	Candidates []Ref  `json:"candidates"`
}
type AssignmentWait struct {
	Person   AssignmentRole `json:"person"`
	Body     string         `json:"body"`
	Expected string         `json:"expected"`
	Status   string         `json:"status"`
	Quote    string         `json:"quote"`
	Promise  *Ref           `json:"promise"`
	Link     bool           `json:"link"`
}
type AssignmentMatch struct {
	Ref         Ref    `json:"ref"`
	Title       string `json:"title"`
	Due         string `json:"due"`
	Deliverable string `json:"deliverable"`
	Assignor    string `json:"assignor"`
	Reason      string `json:"reason"`
}
type AssignmentRow struct {
	ID          string            `json:"id"`
	Kind        string            `json:"kind"`
	Title       string            `json:"title"`
	Parent      string            `json:"parent"`
	BlockedBy   []string          `json:"blockedBy"`
	Selected    bool              `json:"selected"`
	Quote       string            `json:"quote"`
	Due         string            `json:"due"`
	Deliverable string            `json:"deliverable"`
	Roles       []AssignmentRole  `json:"roles"`
	Waits       []AssignmentWait  `json:"waits"`
	Matches     []AssignmentMatch `json:"matches"`
	Distinct    bool              `json:"distinct"`
}
type AssignmentEdit struct {
	OperationID string          `json:"operationId"`
	BatchID     string          `json:"batchId"`
	Rev         int64           `json:"rev"`
	Digest      string          `json:"digest"`
	Rows        []AssignmentRow `json:"rows"`
}
type AssignmentDetail struct {
	BatchID string           `json:"batchId"`
	Source  AssignmentSource `json:"source"`
	Work    Ref              `json:"work"`
	Row     AssignmentRow    `json:"row"`
	Checked bool             `json:"checked"`
}

func (a *Agent) RecordAssignment(sessionID, messageID, at, zone string) (access.Ref, error) {
	return access.Ref{}, access.ErrRestricted
}
func (a *Agent) SuggestAssignment(req ReportRequest) (Batch, error) {
	return Batch{}, access.ErrRestricted
}
func (s *Service) EditAssignment(q AssignmentEdit) (Batch, error)             { return Batch{}, ErrConflict }
func (s *Service) AssignmentDetails() ([]AssignmentDetail, error)             { return nil, ErrConflict }
func (s *Service) CheckAssignment(work Ref, rowID string, checked bool) error { return ErrConflict }
