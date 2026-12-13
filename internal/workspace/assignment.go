package workspace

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
	Change      *AssignmentChange `json:"change,omitempty"`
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
	History []AssignmentEvent `json:"history,omitempty"`
	Flags   []string          `json:"flags,omitempty"`
	Status  string            `json:"status,omitempty"`
	BatchID string            `json:"batchId"`
	Source  AssignmentSource  `json:"source"`
	Work    Ref               `json:"work"`
	Row     AssignmentRow     `json:"row"`
	Checked bool              `json:"checked"`
}

type AssignmentChange struct {
	Kind         string `json:"kind"`
	Target       *Ref   `json:"target"`
	Before       string `json:"before"`
	Value        string `json:"value"`
	WaitIndex    int    `json:"waitIndex"`
	Expected     string `json:"expected"`
	Recipient    string `json:"recipient,omitempty"`
	Dependencies []Ref  `json:"dependencies,omitempty"`
}
type AssignmentEvent struct {
	BatchID  string           `json:"batchId"`
	Source   AssignmentSource `json:"source"`
	Change   AssignmentChange `json:"change"`
	Revision int64            `json:"revision"`
	At       string           `json:"at"`
	Reverted bool             `json:"reverted"`
}
