package canvas

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/workspace"
)

var errClarifyDrawing = errors.New("clarification_required")

type ChatPreview struct {
	Receipt       *ChatRecovery `json:"receipt,omitempty"`
	Approval      ChatApproval  `json:"approval"`
	Command       Command       `json:"command"`
	Before        []Element     `json:"before"`
	PreviousTitle string        `json:"previousTitle"`
	Sources       []access.Ref  `json:"sources"`
	Choices       []Summary     `json:"choices"`
}

type ChatApproval struct {
	Token        string `json:"token"`
	Task         string `json:"task"`
	CanvasID     string `json:"canvasId"`
	BaseRevision int64  `json:"baseRevision"`
	Focus        string `json:"focus"`
}
type ChatReceipt struct {
	CanvasID string `json:"canvasId"`
	Revision int64  `json:"revision"`
	Focus    string `json:"focus"`
}

type chatTicket struct {
	approval ChatApproval
	command  Command
	line     string
	heading  string
	until    time.Time
}

func (s *Service) PreviewChatCanvas(task, targetID string) (ChatPreview, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	var v ChatPreview
	var line, heading string
	err := s.transaction(func(tx *sql.Tx) error {
		receipt, e := s.chatReceipt(tx, task)
		if e != nil {
			return e
		}
		if receipt != nil {
			if targetID != "" && targetID != receipt.CanvasID {
				return workspace.ErrConflict
			}
			v.Receipt = receipt
			return nil
		}
		s.chat = nil
		d, session, refs, e := workspace.ChatDrawingTx(s.ctx, s.db, tx, task, targetID)
		if e != nil {
			return e
		}
		v.Sources = refs
		c := Command{Action: "edit", Title: d.Title, OpID: "chat_" + digest([]byte(task))}
		var lastLine string
		switch d.Target {
		case "new":
			if targetID != "" {
				return invalid
			}
			c.Action = "create"
			c.CanvasID = rand.Text()
		case "last":
			e = tx.QueryRow("SELECT board,line FROM agent_chat_board WHERE session=? ORDER BY rowid DESC LIMIT 1", session).Scan(&c.CanvasID, &lastLine)
			if e != nil || targetID != "" && targetID != c.CanvasID {
				return workspace.ErrConflict
			}
		default:
			for _, choice := range d.Choices {
				v.Choices = append(v.Choices, Summary{ID: choice.ID, Title: d.Target, Revision: choice.Revision})
			}
			if len(v.Choices) > 0 {
				return nil
			}
			if d.BoardID == "" {
				return workspace.ErrConflict
			}
			c.CanvasID = d.BoardID
		}
		if c.Action == "edit" {
			if e = tx.QueryRow("SELECT title,revision FROM canvas WHERE id=?", c.CanvasID).Scan(&v.PreviousTitle, &c.BaseRevision); e != nil {
				return e
			}
			if e = s.checkBoard(tx, c.CanvasID, c.BaseRevision, d.Changes...); e != nil {
				return e
			}
		}
		all, e := load(tx, c.CanvasID)
		if e != nil {
			return e
		}
		if c.Action == "edit" {
			if c.Title != "" {
				return errClarifyDrawing
			}
			err := tx.QueryRow("SELECT element FROM agent_chat_heading WHERE board=?", c.CanvasID).Scan(&heading)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		} else {
			heading = rand.Text()
		}
		line, e = drawChanges(&c, all, d.Changes, lastLine, heading)
		if e != nil {
			return e
		}
		for _, item := range c.Put {
			if old, ok := all[item.ID]; ok {
				v.Before = append(v.Before, old)
			}
		}
		for _, id := range c.Remove {
			v.Before = append(v.Before, all[id])
		}
		if _, e = (patch{Put: c.Put, Remove: c.Remove}).swap(tx, all, "edit", false); e != nil {
			return e
		}
		v.Command = c
		v.Approval = ChatApproval{Token: rand.Text(), Task: task, CanvasID: c.CanvasID, BaseRevision: c.BaseRevision}
		if len(c.Put) > 0 {
			v.Approval.Focus = c.Put[0].ID
		}
		return nil
	})
	if err != nil {
		return ChatPreview{}, err
	}
	if v.Approval.Token != "" {
		s.chat = &chatTicket{v.Approval, v.Command, line, heading, time.Now().Add(5 * time.Minute)}
	}
	return v, nil
}

func (s *Service) checkBoard(tx *sql.Tx, id string, rev int64, edit ...workspace.DrawingChange) error {
	var ok bool
	if e := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM canvas WHERE id=? AND revision=?)", id, rev).Scan(&ok); e != nil {
		return e
	}
	if !ok {
		return workspace.ErrConflict
	}
	return workspace.CheckChatBoardTx(s.ctx, s.db, tx, id, rev, edit...)
}

func (s *Service) DiscardChatCanvas(token string) {
	s.gate.Lock()
	defer s.gate.Unlock()
	if s.chat != nil && s.chat.approval.Token == token {
		s.chat = nil
	}
}

func (s *Service) ConfirmChatCanvas(a ChatApproval) (ChatReceipt, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	c := Command{OpID: "chat_" + digest([]byte(a.Task)), CanvasID: a.CanvasID, BaseRevision: a.BaseRevision}
	rev, err := s.apply(c, a, func(tx *sql.Tx, c *Command) error {
		t := s.chat
		if t == nil || t.approval != a || !time.Now().Before(t.until) {
			return invalid
		}
		d, session, _, e := workspace.ChatDrawingTx(s.ctx, s.db, tx, a.Task, a.CanvasID)
		if e != nil {
			return e
		}
		*c = t.command
		if c.Action == "edit" {
			if e = s.checkBoard(tx, c.CanvasID, c.BaseRevision, d.Changes...); e != nil {
				return e
			}
		}
		if c.Action == "create" {
			if _, e = tx.Exec("INSERT INTO agent_chat_heading(board,element) VALUES(?,?)", c.CanvasID, t.heading); e != nil {
				return e
			}
		}
		_, e = tx.Exec("INSERT INTO agent_chat_board VALUES(?,?,?,?,?)", a.Task, session, c.CanvasID, c.BaseRevision+1, t.line)
		return e
	})
	if err != nil {
		return ChatReceipt{}, err
	}
	if s.chat != nil && s.chat.approval == a {
		s.chat = nil
	}
	return ChatReceipt{a.CanvasID, rev, a.Focus}, nil
}

// Resolve labels against the whole scene. Ambiguity must never select the
// first map entry. Existing anchors, widgets, images and frames are protected.
func drawChanges(c *Command, original scene, changes []workspace.DrawingChange, lastLine, heading string) (string, error) {
	all := scene{}
	for id, e := range original {
		all[id] = e
	}
	find := func(label, expected string) (Element, error) {
		var out Element
		for _, e := range all {
			if e.Label != label || label == "" {
				continue
			}
			if out.ID != "" || e.Anchor != nil || strings.HasPrefix(e.ID, proposalPrefix) || e.Kind != "shape" && e.Kind != "text" && e.Kind != "note" {
				return Element{}, workspace.ErrConflict
			}
			out = e
		}
		if out.ID == "" || expected != "" && out.ID != expected {
			return out, workspace.ErrConflict
		}
		return out, nil
	}
	put := func(e Element) {
		all[e.ID] = e
		for j, item := range c.Put {
			if item.ID == e.ID {
				c.Put[j] = e
				return
			}
		}
		c.Put = append(c.Put, e)
	}
	hasHeading := false
	var line string
	for _, x := range changes {
		if x.Action == "role" {
			b := x.Binding
			if b.ID == "" || b.Parent == "" || b.Role == nil || b.Replaces == nil {
				return "", errClarifyDrawing
			}
			parent, err := find(x.Parent, b.Parent)
			if err != nil {
				return "", err
			}
			e, err := find(x.Label, b.ID)
			if err != nil || e.Kind != "shape" || e.ParentID != parent.ID || e.Role != b.Replaces.Title || e.Hidden || e.Stale || e.Missing {
				return "", workspace.ErrConflict
			}
			e.Role = b.Role.Title
			put(e)
			continue
		}
		id := x.Binding.ID
		if id == "" {
			id = rand.Text()
		} else if _, exists := all[id]; exists {
			return "", workspace.ErrConflict
		}
		switch x.Action {
		case "heading":
			if hasHeading || heading == "" || !text(x.Label, 512) {
				return "", errClarifyDrawing
			}
			hasHeading = true
			e := original[heading]
			if c.Action == "create" {
				e = Element{ID: heading, Kind: "text", Bounds: Box{0, -96, 640, 64}, Z: 0}
			} else if e.Kind != "text" || e.Anchor != nil || e.Hidden || e.Stale || e.Missing {
				return "", errClarifyDrawing
			}
			e.Label = x.Label
			put(e)
		case "node", "text", "note", "group":
			n := len(all)
			e := Element{ID: id, Kind: x.Action, Label: x.Label, Bounds: Box{float64(n%4) * 260, float64(n/4) * 140, 210, 92}, Z: n, Ports: []Port{{"in", 0, .5, "left"}, {"out", 1, .5, "right"}}}
			if x.Action == "node" || x.Action == "group" {
				e.Kind = "shape"
				e.StencilID = "rounded"
				e.Version = 1
				if x.Action == "group" {
					e.StencilID = "group"
					e.Bounds.W = 980
					e.Bounds.H = 360
				}
			}
			if x.Parent != "" {
				parent, err := find(x.Parent, x.Binding.Parent)
				if err != nil {
					return "", err
				}
				e.ParentID = parent.ID
				if x.Binding.Role != nil {
					e.Role = x.Binding.Role.Title
				}
			}
			put(e)
		case "removeLine":
			if lastLine == "" || all[lastLine].Kind != "edge" {
				return "", workspace.ErrConflict
			}
			c.Remove = append(c.Remove, lastLine)
			delete(all, lastLine)
		default:
			e, err := find(x.Label, x.Binding.From)
			if err != nil {
				return "", err
			}
			switch x.Action {
			case "remove":
				c.Remove = append(c.Remove, e.ID)
				delete(all, e.ID)
			case "rename":
				if e.ID == heading {
					return "", errClarifyDrawing
				}
				if !text(x.Value, 512) {
					return "", invalid
				}
				e.Label = x.Value
				put(e)
			case "left", "right":
				dx, ok := horizontalMove(all, e, x.Action == "right")
				if !ok {
					return "", errClarifyDrawing
				}
				e.Bounds.X += dx
				put(e)
				for _, link := range all {
					if link.Edge == nil {
						continue
					}
					edge := *link.Edge
					if edge.From.NodeID != e.ID && edge.To.NodeID != e.ID {
						continue
					}
					if link.Anchor != nil || strings.HasPrefix(link.ID, proposalPrefix) {
						return "", invalid
					}
					if edge.From.NodeID == e.ID {
						edge.From.X += dx
					}
					if edge.To.NodeID == e.ID {
						edge.To.X += dx
					}
					link.Edge = &edge
					put(link)
				}
			case "line":
				other, err := find(x.Value, x.Binding.To)
				if err != nil {
					return "", err
				}
				edge := &Edge{From: End{e.ID, "out", e.Bounds.X + e.Bounds.W, e.Bounds.Y + e.Bounds.H/2}, To: End{other.ID, "in", other.Bounds.X, other.Bounds.Y + other.Bounds.H/2}}
				put(Element{ID: id, Kind: "edge", Edge: edge, Z: len(all)})
				line = id
			default:
				return "", invalid
			}
		}
	}
	if c.Action == "create" && !hasHeading {
		return "", errClarifyDrawing
	}
	return line, nil
}

// Move toward the nearest sibling without crossing it. Share the free
// space between the move and the remaining gap, leaving room for ports.
func horizontalMove(all scene, moving Element, right bool) (float64, bool) {
	b := moving.Bounds
	const stride, clearance = 260.0, 16.0
	step := stride
	for _, other := range all {
		o := other.Bounds
		if other.ID == moving.ID || other.Kind == "edge" || other.ParentID != moving.ParentID || o.Y >= b.Y+b.H || o.Y+o.H <= b.Y {
			continue
		}
		if right && o.X+o.W <= b.X || !right && o.X >= b.X+b.W {
			continue
		}
		gap := b.X - (o.X + o.W)
		if right {
			gap = o.X - (b.X + b.W)
		}
		if gap < clearance+1 {
			return 0, false
		}
		if gap < stride+clearance {
			step = min(step, gap/2, gap-clearance)
		}
	}
	if !right {
		step = -step
	}
	return step, true
}
