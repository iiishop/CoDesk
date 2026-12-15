package workspace

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/store"
)

// Model suggestions are declarative. The host binds factual endpoints.
// The canvas service verifies the live elements before committing a patch.
type Drawing struct {
	rosterTarget access.Ref      // host-only constraint during fact validation
	Choices      []access.Ref    `json:"-"`
	BoardID      string          `json:"-"`
	Target       string          `json:"target"`
	Title        string          `json:"title"`
	Changes      []DrawingChange `json:"changes"`
}
type DrawingChange struct {
	Binding drawingBinding `json:"-"`
	Action  string         `json:"action"`
	Label   string         `json:"label"`
	Value   string         `json:"value"`
	Parent  string         `json:"parent"`
}

const drawingPolicy = `Canvas only on explicit request. For facts retrieve evidence before proposing. Never claim success. codesk_stage takes item.canvas with target (new, last for explicit follow-up, or exact board title), title (NEW board only), changes array. New board needs one heading. Each change has action and label. For an organization chart set title and heading label to 组织图. Add group with exact organization name, then one node per current employee, label=exact person name, parent=exact organization name. Strip source annotations. No lines for membership. Only directed sourced relations allow factual line (label=from, value=to). note/text quote sources exactly. Free sketches can use user-provided labels. Existing board: to refresh a current position use a single role change with label=exact person name, parent=exact organization name, no value. Retrieve current affiliations first. heading changes native title, left/right move, rename uses value, remove or removeLine deletes. Never invent endpoints.`

var errRosterChoice = errors.New("multiple matching organizations")
var errRosterFiltered = errors.New("employment outside lookup filter")

func (l modelLookup) excludesRoles() bool {
	return l.Scope == "workspace" && len(l.Kinds) > 0 && !slices.Contains(l.Kinds, "affiliation")
}

func (d Drawing) groupsMembers() bool {
	return slices.ContainsFunc(d.Changes, func(v DrawingChange) bool { return v.Parent != "" || v.Action == "group" })
}

// A roster selects an organization, not just whichever matching identity
// happens to have visible employment records. Explicit relationship diagrams
// without membership groups can still contain several organizations.
func (s *Service) proposeDrawing(q ChatRequest, used modelLookup, page *lookupPage, roster bool, raw []byte, parts []string, source int) (saved storedDrawing, err error) {
	err = s.readRecall(func(r *recallRead) error {
		var d *Drawing
		var e error
		if !roster {
			d, e = parseDrawingWithSources(raw, q.Question, parts, q.Sources)
			if e != nil {
				return e
			}
		}
		grouping := roster || d.groupsMembers()
		if !grouping && source != 0 {
			return errProposal
		}
		var target access.Ref
		if grouping {
			target, e = s.rosterTarget(r.tx, q, used, page, source)
			if e != nil {
				return e
			}
			// An employer returned only as an endpoint of one person's
			// appointment supports that edit, not a new organization roster.
			if used.Scope == "workspace" && page.Roster.Via[0].ID == "" && (roster || d.Target == "new") {
				return errClarify
			}
		}
		if roster {
			if target.ID == "" {
				return errClarify
			}
			if used.Scope != "workspace" || used.Offset != 0 || page == nil || page.incomplete() {
				return errClarify
			}
			if used.excludesRoles() && target.ID != "" && !slices.ContainsFunc(q.Sources, func(ref access.Ref) bool {
				return ref.Kind == "field" && strings.HasPrefix(ref.Part, "affiliation/")
			}) {
				return errRosterFiltered
			}
			d, e = s.rosterDrawing(r.tx, target, q.Sources, parts)
			if e != nil {
				return e
			}
		}
		d.rosterTarget = target
		saved, e = s.stageDrawing(r.tx, *d, q, parts, used)
		return e
	})
	return
}

// Expand only an explicit roster proposal. Use the exact name versions
// attached to each employment record, then apply normal drawing validation.
func (s *Service) rosterDrawing(tx *sql.Tx, target access.Ref, refs []access.Ref, parts []string) (*Drawing, error) {
	d := &Drawing{Target: "new", Title: "组织图", Changes: []DrawingChange{{Action: "heading", Label: "组织图"}}}
	field := adapters()["field"]
	groups := map[access.Ref]bool{}
	members := map[drawingPair]bool{}
	for _, ref := range refs {
		if ref.Kind != "field" || !strings.HasPrefix(ref.Part, "affiliation/") {
			continue
		}
		n, e := field(s.ctx, tx, ref)
		if e != nil {
			return nil, e
		}
		if n.Load == nil || len(n.Sources) < 2 {
			return nil, errClarify
		}
		person, org := n.Sources[0], n.Sources[1]
		if target.ID != "" && org != target {
			continue
		}
		i, j := slices.Index(refs, person), slices.Index(refs, org)
		if i < 0 || j < 0 {
			return nil, errClarify
		}
		if !groups[org] {
			d.Changes = append(d.Changes, DrawingChange{Action: "group", Label: parts[j]})
			groups[org] = true
		}
		pair := drawingPair{person, org}
		if !members[pair] {
			d.Changes = append(d.Changes, DrawingChange{Action: "node", Label: parts[i], Parent: parts[j]})
			members[pair] = true
		}
	}
	if len(members) == 0 {
		return nil, errClarify
	}
	return validateDrawing(*d, "", parts, refs)
}

func parseDrawing(raw []byte, question string, parts []string) (*Drawing, error) {
	return parseDrawingWithSources(raw, question, parts, nil)
}

func parseDrawingWithSources(raw []byte, question string, parts []string, refs []access.Ref) (*Drawing, error) {
	var req struct {
		Item struct {
			OrganizationSource int     `json:"organizationSource,omitempty"`
			Canvas             Drawing `json:"canvas"`
			Temporary          string  `json:"temporary,omitempty"`
		} `json:"item"`
	}
	if decodeArgs(raw, &req) != nil {
		return nil, errProposal
	}
	return validateDrawing(req.Item.Canvas, question, parts, refs)
}

func validateDrawing(d Drawing, question string, parts []string, refs []access.Ref) (*Drawing, error) {
	if !required(d.Target, 512) || len(d.Title) > 512 || len(d.Changes) == 0 || len(d.Changes) > 64 {
		return nil, errProposal
	}
	if d.Target == "new" && !required(d.Title, 512) || d.Target != "new" && d.Title != "" {
		return nil, errClarify
	}
	if d.Target != "new" && d.Target != "last" && !strings.Contains(question, d.Target) {
		return nil, errClarify
	}
	hasHeading := false
	for _, v := range d.Changes {
		if len(v.Label) > 512 || len(v.Value) > 512 || len(v.Parent) > 512 || internalText.MatchString(v.Label+v.Value) {
			return nil, errProposal
		}
		switch v.Action {
		case "heading":
			if hasHeading || !required(v.Label, 512) || v.Parent != "" || v.Value != "" || d.Target != "new" && !strings.Contains(question, v.Label) {
				return nil, errClarify
			}
			hasHeading = true
		case "node", "note", "text", "group":
			if !required(v.Label, 512) {
				return nil, errProposal
			}
			if v.Action != "node" {
				continue
			}
			// A name repeated in a role or exchange is still one identity.
			names := 0
			for i, r := range refs {
				if r.Kind == "field" && r.Part == "name" && parts[i] == v.Label {
					names++
				}
			}
			if names > 1 {
				return nil, errClarify
			}
			if names == 0 && !strings.Contains(question, v.Label) {
				n := 0
				for _, part := range parts {
					if strings.Contains(part, v.Label) {
						n++
					}
				}
				if n != 1 {
					return nil, errClarify
				}
			}
		case "role":
			if d.Target == "new" || len(d.Changes) != 1 || !required(v.Parent, 512) || !required(v.Label, 512) || v.Value != "" {
				return nil, errClarify
			}
		case "left", "right", "rename", "line":
			if !required(v.Label, 512) {
				return nil, errProposal
			}
		case "remove", "removeLine":
			if d.Target == "new" || v.Action == "remove" && (!required(v.Label, 512) || !strings.Contains(question, v.Label)) {
				return nil, errClarify
			}
		default:
			return nil, errProposal
		}
	}
	if d.Target == "new" && !hasHeading {
		return nil, errClarify
	}
	return &d, nil
}

// Only the host can construct this envelope. Bind a pending proposal to
// its exact operations, source versions and target history. A legacy
// checked flag alone says nothing about which fields were verified.
type drawingTarget struct {
	Revision int64            `json:"revision"`
	History  string           `json:"history,omitempty"`
	Fact     bool             `json:"fact"`
	Bindings []drawingBinding `json:"bindings,omitempty"`
}

type storedDrawing struct {
	Organization access.Ref               `json:"organization,omitzero"`
	Targets      map[string]drawingTarget `json:"targets,omitempty"`
	Bindings     []drawingBinding         `json:"bindings,omitempty"`
	Drawing
	Checked bool   `json:"checked"`
	Fact    bool   `json:"fact"`
	Proof   string `json:"proof"`
}

type drawingOrigin struct {
	Bindings    []drawingBinding
	Revision    int64 `json:"-"`
	Board, Task string
	Fact        bool
}

// Resolve "last" in this session and every candidate for an ambiguous
// title. A change of target or a later agent edit requires a fresh proposal.
// History cleanup cannot convert a previously sourced board to a free one.
func drawingOrigins(tx *sql.Tx, session, target string) ([]drawingOrigin, error) {
	if target == "new" {
		return nil, nil
	}
	return boardOrigins(tx, session, target, "")
}
func boardOrigins(tx *sql.Tx, session, target, id string) ([]drawingOrigin, error) {
	rows, e := tx.Query(`SELECT c.id,c.revision,coalesce(b.task,''),coalesce(v.drawing,'{}'),
 coalesce(r.sources,'[]'),b.task IS NOT NULL AND coalesce(json_extract(v.drawing,'$.fact'),1)
 FROM canvas c LEFT JOIN agent_chat_board b ON b.board=c.id
 LEFT JOIN agent_chat_review v ON v.task=b.task
 LEFT JOIN agent_chat_receipt r ON r.task=b.task
 WHERE CASE WHEN ?3<>'' THEN c.id=?3 WHEN ?1='last' THEN c.id=(SELECT board FROM agent_chat_board WHERE session=?2 ORDER BY rowid DESC LIMIT 1)
 ELSE c.title=?1 END ORDER BY c.id,b.rowid`, target, session, id)
	if e != nil {
		return nil, e
	}
	return collect(rows, func(row *sql.Rows) (o drawingOrigin, err error) {
		var raw, sources string
		if err = row.Scan(&o.Board, &o.Revision, &o.Task, &raw, &sources, &o.Fact); err != nil {
			return
		}
		// Only the board actually committed by this task owns its bindings.
		var saved storedDrawing
		if err = json.Unmarshal([]byte(raw), &saved); err != nil {
			return
		}
		o.Bindings = saved.Bindings
		if saved.Targets != nil {
			selected, ok := saved.Targets[o.Board]
			if !ok || selected.History == "" {
				err = access.ErrRestricted
				return
			}
			o.Fact, o.Bindings = selected.Fact, selected.Bindings
		}
		if len(o.Bindings) == 0 {
			return
		}
		var refs []access.Ref
		if err = json.Unmarshal([]byte(sources), &refs); err != nil {
			return
		}
		for i, b := range o.Bindings {
			if b.Role != nil && (!slices.Contains(refs, b.Role.Organization) || !slices.Contains(refs, b.Role.Employment) || b.Source == nil || *b.Source != b.Role.person()) {
				err = access.ErrRestricted
				return
			}
			if b.Source != nil && !slices.Contains(refs, *b.Source) {
				o.Bindings[i] = drawingBinding{}
			}
		}
		return
	})
}

func (d storedDrawing) proof(task, version string, refs []access.Ref, prior []drawingOrigin) (string, error) {
	fields := []any{"drawing-v3", task, version, refs, prior, d.Fact, d.Drawing, d.Bindings}
	if d.groupsMembers() {
		// Rebuild pending proposals when the target selection rules change.
		fields = append(fields, "roster-scope-v2", d.Organization)
	}
	if d.Targets != nil {
		fields = append(fields, d.Targets)
	}
	data, e := json.Marshal(fields)
	if e != nil {
		return "", e
	}
	return sum(data), nil
}

// Validate before acknowledging the tool call. Only the raw,
// authorized fragments seen on this turn can supply new assertions.
func (s *Service) stageDrawing(tx *sql.Tx, d Drawing, q ChatRequest, parts []string, used modelLookup) (storedDrawing, error) {
	var saved storedDrawing
	if len(q.Sources) != len(parts) {
		return saved, access.ErrRestricted
	}
	if d.rosterTarget.ID != "" {
		if e := currentDrawing(tx, q.Task); e != nil {
			return saved, e
		}
	}
	prior, e := drawingOrigins(tx, q.SessionID, d.Target)
	if e != nil {
		return saved, e
	}
	if d.Target == "new" || d.Target == "last" {
		plan, err := s.stageBoard(tx, d, q, parts, used, prior)
		if errors.Is(err, access.ErrRestricted) {
			return saved, errClarify
		}
		return plan, err
	}

	// A title can identify several boards. Keep authorized but incompatible
	// choices visible without giving them a usable proof or merging histories.
	saved = storedDrawing{Drawing: d, Organization: d.rosterTarget, Checked: true, Targets: map[string]drawingTarget{}}
	valid := false
	for len(prior) > 0 {
		board, rest := splitBoard(prior)
		prior = rest
		id, rev := board[0].Board, board[0].Revision
		plan, err := s.stageBoard(tx, d, q, parts, used, board)
		if errors.Is(err, access.ErrRestricted) {
			continue
		}
		if errors.Is(err, errClarify) {
			saved.Targets[id] = drawingTarget{Revision: rev}
			continue
		}
		if err != nil {
			return saved, err
		}
		saved.Targets[id] = drawingTarget{Revision: rev, History: plan.Proof, Fact: plan.Fact, Bindings: plan.Bindings}
		valid = true
	}
	if !valid {
		return saved, errClarify
	}
	saved.Proof, e = saved.proof(q.Task, q.Version, q.Sources, nil)
	return saved, e
}

// drawingOrigins orders receipts by board and then commit order.
func splitBoard(prior []drawingOrigin) ([]drawingOrigin, []drawingOrigin) {
	i := 1
	for i < len(prior) && prior[i].Board == prior[0].Board {
		i++
	}
	return prior[:i], prior[i:]
}

func (s *Service) stageBoard(tx *sql.Tx, d Drawing, q ChatRequest, parts []string, used modelLookup, prior []drawingOrigin) (storedDrawing, error) {
	refresh := d.Changes[0].Action == "role"
	if len(prior) > 0 && !refresh {
		if err := CheckChatBoardTx(s.ctx, s.db, tx, prior[0].Board, prior[0].Revision); err != nil {
			return storedDrawing{}, err
		}
	}
	var e error
	// Manual illustration from a selected paragraph is supported separately
	// from lookup-driven, memory-backed and structured fact drawings.
	fact := used.Scope != "" || q.LookupOf != "" || len(q.Memory) > 0 ||
		slices.ContainsFunc(q.Sources, func(r access.Ref) bool { return r.Kind != "paragraph" }) ||
		slices.ContainsFunc(prior, func(o drawingOrigin) bool { return o.Fact })
	saved := storedDrawing{Drawing: d, Organization: d.rosterTarget, Checked: true, Fact: fact}
	if fact && d.groupsMembers() && d.rosterTarget.ID == "" {
		return saved, errClarify
	}
	if refresh && (!fact || len(prior) == 0) {
		return saved, access.ErrRestricted
	}
	if fact {
		if e = s.validateFactDrawing(tx, &saved, prior, q.Sources, parts); e != nil {
			if refresh && errors.Is(e, errClarify) {
				return saved, access.ErrRestricted
			}
			return saved, e
		}
		if refresh {
			if e = checkBoardSources(s.ctx, s.db, tx, prior[0].Board, prior[0].Revision, saved.Bindings); e != nil {
				return saved, e
			}
		}
	} else {
		// Preserve explicit ordinary edits. This path cannot opt a fact board out.
		for _, v := range d.Changes {
			if d.Target == "new" && v.Parent != "" && !strings.Contains(q.Question, v.Parent) {
				return saved, errClarify
			}
			switch v.Action {
			case "group":
				if d.Target == "new" && len(parts) == 0 && !strings.Contains(q.Question, v.Label) {
					return saved, errClarify
				}
			case "line":
				if v.Value == "" || !strings.Contains(q.Question, v.Label) || !strings.Contains(q.Question, v.Value) {
					return saved, errClarify
				}
			case "note", "text":
				if !strings.Contains(q.Question, v.Label) && !slices.Contains(parts, v.Label) {
					return saved, errClarify
				}
			case "rename":
				if !strings.Contains(q.Question, v.Value) {
					return saved, errClarify
				}
			}
		}
	}
	saved.Proof, e = saved.proof(q.Task, q.Version, q.Sources, prior)
	return saved, e
}

// A membership and a directed organization relation are distinct facts.
// Keep identities (including revision) until both endpoints are resolved.
type drawingPair struct{ from, to access.Ref }

func (s *Service) validateFactDrawing(tx *sql.Tx, d *storedDrawing, prior []drawingOrigin, refs []access.Ref, parts []string) error {
	names := map[string]access.Ref{}
	quotes := map[string]bool{}
	membership := map[drawingPair]bool{}
	roles := map[drawingPair][]drawingRole{}
	teams := map[access.Ref]bool{}
	relations := map[drawingPair]bool{}
	field := adapters()["field"]
	for i, r := range refs {
		switch {
		case r.Kind == "field" && r.Part == "name":
			label := parts[i]
			if old, ok := names[label]; ok && old != r {
				names[label] = access.Ref{}
			} else {
				names[label] = r
			}
		case r.Kind == "relation":
			ends, e := relationNames(tx, r)
			if e != nil {
				return e
			}
			relations[drawingPair{ends[0], ends[1]}] = true
		case r.Kind == "field" && strings.HasPrefix(r.Part, "affiliation/"):
			n, e := field(s.ctx, tx, r)
			if e != nil {
				return e
			}
			if n.Load == nil || len(n.Sources) < 2 {
				return access.ErrRestricted
			}
			person, org := n.Sources[0], n.Sources[1]
			pair := drawingPair{person, org}
			membership[pair] = true
			role := drawingRole{Employment: r, Organization: org, Title: strings.TrimPrefix(parts[i], "现任 · ")}
			roles[pair] = append(roles[pair], role)
			if len(n.Sources) == 3 {
				team := n.Sources[2]
				if org == d.rosterTarget {
					teams[team] = true
				}
				membership[drawingPair{person, team}] = true
				teamPair := drawingPair{person, team}
				roles[teamPair] = append(roles[teamPair], role)
				membership[drawingPair{team, org}] = true
			}
		default:
			quotes[parts[i]] = true
		}
	}
	// Closed set of host captions. Never interpret prose, question substrings
	// or a count of recognizable names as evidence.
	caption := func(label string) bool {
		return label == "组织图" || label == "关系图" || label == "概览" || names[label].ID != "" && (d.rosterTarget.ID == "" || names[label] == d.rosterTarget)
	}
	if d.Target == "new" && !caption(d.Title) {
		return errClarify
	}
	for _, v := range d.Changes {
		if d.rosterTarget.ID != "" {
			// Resolve every group and parent to the selected organization
			// or one of its evidenced teams, using the exact field revision.
			group := v.Parent
			if v.Action == "group" {
				group = v.Label
			}
			if group != "" && names[group] != d.rosterTarget && !teams[names[group]] {
				return errClarify
			}
		}
		if v.Parent != "" && !membership[drawingPair{names[v.Label], names[v.Parent]}] {
			return errClarify
		}
		switch v.Action {
		case "heading":
			if !caption(v.Label) {
				return errClarify
			}
		case "note", "text":
			if !quotes[v.Label] && names[v.Label].ID == "" {
				return errClarify
			}
		case "role", "group", "node":
			if names[v.Label].ID == "" {
				return errClarify
			}
		case "line":
			if !relations[drawingPair{names[v.Label], names[v.Value]}] {
				return errClarify
			}
		case "left", "right", "remove", "removeLine":
			// Layout and removal do not introduce an assertion.
			continue
		default:
			// Relabelling could silently change existing edges and memberships.
			return errClarify
		}
	}
	return s.bindDrawing(tx, d, prior, names, roles)
}

// Reserved for shapes created by the host. User edits may move them, but
// cannot recreate a removed shape under an ID still named in a receipt.
const FactElementPrefix = "fact_"

// Aligned with Drawing.Changes. These are host-only fields, never model
// arguments. A creating change records the exact name fragment. Consumers
// pin the native IDs that the canvas must resolve before issuing a ticket.
type drawingBinding struct {
	Role     *drawingRole `json:"role,omitempty"`
	Replaces *drawingRole `json:"replaces,omitempty"`
	ID       string       `json:"id,omitempty"`
	Source   *access.Ref  `json:"source,omitempty"`
	Parent   string       `json:"parent,omitempty"`
	From     string       `json:"from,omitempty"`
	To       string       `json:"to,omitempty"`
}

func (s *Service) bindDrawing(tx *sql.Tx, saved *storedDrawing, prior []drawingOrigin, names map[string]access.Ref, roles map[drawingPair][]drawingRole) error {
	// Only the actual live shape can use its creating receipt. Never infer
	// identity from co-occurrence of a name and a source on the same board.
	created := map[string]drawingBinding{}
	var board string
	for _, o := range prior {
		if board != "" && o.Board != board {
			return errClarify
		}
		board = o.Board
		for _, b := range o.Bindings {
			if b.ID != "" && b.Source != nil {
				created[b.ID] = b
			}
		}
	}
	byLabel := map[string]drawingBinding{}
	add := func(label string, b drawingBinding) {
		if _, exists := byLabel[label]; exists {
			b = drawingBinding{}
		}
		byLabel[label] = b
	}
	if board != "" {
		rows, e := tx.Query(`SELECT id,body->>'$.label' FROM canvas_element WHERE canvas_id=? AND coalesce(body->>'$.label','')<>''`, board)
		if e != nil {
			return e
		}
		type element struct{ id, label string }
		elements, e := collect(rows, func(row *sql.Rows) (x element, err error) {
			err = row.Scan(&x.id, &x.label)
			return
		})
		if e != nil {
			return e
		}
		for _, x := range elements {
			add(x.label, created[x.id])
		}
	}
	resolve := func(label string) string {
		b := byLabel[label]
		if b.Source == nil || *b.Source != names[label] {
			return ""
		}
		return b.ID
	}
	saved.Bindings = make([]drawingBinding, len(saved.Changes))
	for i, v := range saved.Changes {
		b := &saved.Bindings[i]
		if v.Parent != "" {
			b.Parent = resolve(v.Parent)
			if b.Parent == "" {
				return errClarify
			}
		}
		switch v.Action {
		case "node", "group", "role":
			ref := names[v.Label]
			positions := roles[drawingPair{ref, names[v.Parent]}]
			if len(positions) > 1 {
				return errClarify
			}
			if len(positions) == 1 {
				b.Role = &positions[0]
			}
			if v.Action == "role" {
				old := byLabel[v.Label]
				if old.Role == nil || b.Role == nil || old.Parent != b.Parent || old.Role.Title == b.Role.Title || old.Role.Organization != names[v.Parent] || old.Source.ID != ref.ID || old.Source.Revision >= ref.Revision {
					return errClarify
				}
				b.ID, b.Source, b.Replaces = old.ID, &ref, old.Role
				continue
			}
			b.ID, b.Source = FactElementPrefix+rand.Text(), &ref
			add(v.Label, *b)
		case "line":
			b.From, b.To = resolve(v.Label), resolve(v.Value)
			if b.From == "" || b.To == "" {
				return errClarify
			}
		case "left", "right", "remove":
			if _, sourced := names[v.Label]; sourced {
				b.From = resolve(v.Label)
				if b.From == "" {
					return errClarify
				}
			}
		case "heading", "note", "text":
			add(v.Label, drawingBinding{})
		}
	}
	return nil
}

// Recheck the selected snapshot inside both preview and commit. A stale
// sibling cannot invalidate a different board or silently select it.
func (s *Service) selectDrawing(tx *sql.Tx, saved *storedDrawing, prior []drawingOrigin, task, version, target string, refs []access.Ref) error {
	choosing := target == "" && len(saved.Targets) > 1
	if target == "" && !choosing {
		for _, o := range prior {
			if _, known := saved.Targets[o.Board]; known {
				continue
			}
			err := CheckChatBoardTx(s.ctx, s.db, tx, o.Board, o.Revision)
			if errors.Is(err, access.ErrRestricted) {
				continue
			}
			if err != nil {
				return err
			}
			return ErrConflict
		}
	}
	for len(prior) > 0 {
		board, rest := splitBoard(prior)
		prior = rest
		id := board[0].Board
		choice, ok := saved.Targets[id]
		if !ok || target != "" && id != target || choice.Revision != board[0].Revision {
			continue
		}
		if err := checkBoardSources(s.ctx, s.db, tx, id, choice.Revision, choice.Bindings); errors.Is(err, access.ErrRestricted) {
			continue
		} else if err != nil {
			return err
		}
		if choosing {
			saved.Choices = append(saved.Choices, access.Ref{Kind: "canvas", ID: id, Revision: choice.Revision})
			continue
		}
		saved.Targets = nil
		saved.Fact, saved.Bindings = choice.Fact, choice.Bindings
		proof, err := saved.proof(task, version, refs, board)
		if err != nil || proof != choice.History {
			return access.ErrRestricted
		}
		saved.BoardID = id
		return nil
	}
	if len(saved.Choices) > 0 {
		return nil
	}
	return access.ErrRestricted
}

// ChatDrawingTx is called in both preview and commit transactions. The
// caller cannot supply a drawing, an actor, a channel or its source list.
func ChatDrawingTx(ctx context.Context, db *store.DB, tx *sql.Tx, task, target string) (Drawing, string, []access.Ref, error) {
	var session, channel, version, raw, body string
	var refs []access.Ref
	var saved storedDrawing
	var accepted bool
	e := tx.QueryRow(`SELECT r.session,r.channel,r.version,r.sources,v.drawing,EXISTS(SELECT 1 FROM agent_chat_board b WHERE b.task=r.task)
 FROM agent_chat_receipt r JOIN agent_chat_review v ON v.task=r.task
 JOIN agent_chat_session s ON r.session=s.id
 WHERE r.task=? AND r.state='completed' AND r.batch IS NULL AND v.outcome='canvas'`, task).Scan(&session, &channel, &version, &raw, &body, &accepted)
	opts, has, key, err := modelconfig.TargetTx(tx)
	if e != nil || err != nil || !has || channelID(opts, key) != channel || json.Unmarshal([]byte(raw), &refs) != nil || json.Unmarshal([]byte(body), &saved) != nil {
		return Drawing{}, "", nil, access.ErrRestricted
	}
	if !accepted {
		if err := checkFlowRun(tx, task); err != nil {
			return Drawing{}, "", nil, err
		}
		prior, e := drawingOrigins(tx, session, saved.Target)
		if e != nil {
			return Drawing{}, "", nil, e
		}
		if saved.Organization.ID != "" {
			if !slices.Contains(refs, saved.Organization) {
				return Drawing{}, "", nil, access.ErrRestricted
			}
			if err = currentDrawing(tx, task); err != nil {
				return Drawing{}, "", nil, err
			}
		}
		history := prior
		if saved.Targets != nil {
			history = nil
		}
		proof, e := saved.proof(task, version, refs, history)
		if e != nil || !saved.Checked || saved.Proof != proof {
			return Drawing{}, "", nil, access.ErrRestricted
		}
		if saved.Targets != nil {
			if e = New(ctx, db).selectDrawing(tx, &saved, prior, task, version, target, refs); e != nil {
				return Drawing{}, "", nil, e
			}
		} else if saved.Target != "new" && saved.Target != "last" {
			// A legacy named proposal lacks a per-board revision snapshot.
			return Drawing{}, "", nil, access.ErrRestricted
		}
	}
	owner := access.New(db, adapters(), access.Channel{ID: channel})
	decisions, err := owner.Decisions().PrivateDecisionsTx(ctx, tx, version, channel, refs, func(access.Ref) bool { return false })
	if err != nil {
		return Drawing{}, "", nil, access.ErrRestricted
	}
	for _, decision := range decisions {
		if !decision.Allowed {
			return Drawing{}, "", nil, access.ErrRestricted
		}
	}
	if err = New(ctx, db).checkMemoryTx(tx, task, owner); err != nil {
		return Drawing{}, "", nil, err
	}
	if len(saved.Bindings) > 0 {
		if len(saved.Bindings) != len(saved.Changes) {
			return Drawing{}, "", nil, access.ErrRestricted
		}
		for i, b := range saved.Bindings {
			saved.Changes[i].Binding = b
		}
	}
	return saved.Drawing, session, refs, nil
}

// CheckChatBoardTx preserves the combined source restrictions of prior
// accepted drawings, even after their transient chat history was cleared.
func CheckChatBoardTx(ctx context.Context, db *store.DB, tx *sql.Tx, id string, rev int64, edit ...DrawingChange) error {
	var pending []drawingBinding
	for _, v := range edit {
		if v.Action == "role" {
			pending = append(pending, v.Binding)
		}
	}
	return checkBoardSources(ctx, db, tx, id, rev, pending)
}
func checkBoardSources(ctx context.Context, db *store.DB, tx *sql.Tx, id string, rev int64, pending []drawingBinding) error {
	opts, has, key, err := modelconfig.TargetTx(tx)
	if err != nil || !has {
		return access.ErrRestricted
	}
	channel := channelID(opts, key)
	gate := access.New(db, adapters(), access.Channel{ID: channel}).Decisions()
	board := access.Ref{Kind: "canvas", ID: id, Revision: rev}
	if _, err = gate.AuthorizeTx(ctx, tx, access.Request{Action: access.Write}, []access.Ref{board}); err != nil {
		return err
	}
	// Missing context after history cleanup cannot prove that no forgotten
	// memory contributed. Keep the native board, but refuse agent reuse.
	rows, err := tx.QueryContext(ctx, `SELECT b.task,r.channel,r.sources,c.ids
 FROM agent_chat_board b LEFT JOIN agent_chat_receipt r ON r.task=b.task
 LEFT JOIN agent_context c ON c.task=b.task WHERE b.board=?`, id)
	if err != nil {
		return err
	}
	type origin struct {
		task               string
		channel, refs, ids sql.NullString
	}
	origins, err := collect(rows, func(row *sql.Rows) (o origin, err error) {
		err = row.Scan(&o.task, &o.channel, &o.refs, &o.ids)
		return
	})
	if err != nil {
		return err
	}
	changes, err := roleTransitions(tx, id, pending)
	if err != nil {
		return err
	}
	visible := New(ctx, db).historyVisibility(tx, nil, nil)
	for _, o := range origins {
		if !o.ids.Valid || !o.refs.Valid {
			return access.ErrRestricted
		}
		if updates := changes[o.task]; len(updates) > 0 {
			var refs []access.Ref
			if json.Unmarshal([]byte(o.refs.String), &refs) != nil {
				return access.ErrRestricted
			}
			for i, r := range refs {
				if next, matched := updates[r]; matched {
					refs[i] = next
				}
			}
			raw, e := json.Marshal(refs)
			if e != nil {
				return e
			}
			o.refs.String = string(raw)
		}
		ok, err := visible(o.task, o.channel, o.refs, o.ids)
		if err != nil {
			return err
		}
		if !ok {
			return access.ErrRestricted
		}
	}
	return nil
}
