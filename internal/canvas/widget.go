package canvas

import (
	"database/sql"
	"encoding/json"
	"errors"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

type node struct {
	Label       string `json:"label,omitempty"`
	Description string `json:"description,omitempty"`
	Direction   string `json:"direction,omitempty"`
	Gap         string `json:"gap,omitempty"`
	Align       string `json:"align,omitempty"`
	Justify     string `json:"justify,omitempty"`
	Columns     int    `json:"columns,omitempty"`
	Surface     string `json:"surface,omitempty"`
	Padding     string `json:"padding,omitempty"`
	Variant     string `json:"variant,omitempty"`
	Tone        string `json:"tone,omitempty"`
	Clamp       any    `json:"clamp,omitempty"`

	Type     string `json:"type"`
	Token    string `json:"token,omitempty"`
	Text     string `json:"text,omitempty"`
	Query    string `json:"queryId,omitempty"`
	Action   string `json:"actionId,omitempty"`
	Children []node `json:"children,omitempty"`
}
type widget struct {
	Version string `json:"version"`
	Theme   string `json:"theme"`
	Root    node   `json:"root"`
}
type permits struct {
	queries  map[string]bool
	complete bool
}

// Reject duplicate keys as well as unexpected properties. A case-insensitive
// alias accepted by encoding/json must not survive into a JS renderer.
func strict(raw string, dest any) error {
	if len(raw) > 32000 || !utf8.ValidString(raw) {
		return invalid
	}
	d := json.NewDecoder(strings.NewReader(raw))
	var walk func(int) error
	walk = func(depth int) error {
		if depth > 24 {
			return invalid
		}
		tok, err := d.Token()
		if err != nil || tok == nil {
			return invalid
		}
		delim, ok := tok.(json.Delim)
		if !ok {
			return nil
		}
		seen := map[string]bool{}
		for d.More() {
			if delim == '{' {
				k, err := d.Token()
				if err != nil || seen[k.(string)] {
					return invalid
				}
				seen[k.(string)] = true
			}
			if err := walk(depth + 1); err != nil {
				return err
			}
		}
		_, err = d.Token()
		return err
	}
	if walk(0) != nil || json.Unmarshal([]byte(raw), dest) != nil {
		return invalid
	}
	canon, err := json.Marshal(dest)
	if err != nil {
		return invalid
	}
	var a, b any
	if json.Unmarshal([]byte(raw), &a) != nil || json.Unmarshal(canon, &b) != nil {
		return invalid
	}
	if !reflect.DeepEqual(a, b) {
		return invalid
	}
	return nil
}

var unsafeText = regexp.MustCompile("(?i)[<>{}`]|://|www[.]|(?:javascript|data|file|mailto):|=>|\\x00")

func plain(v string) bool { return text(v, 512) && !unsafeText.MatchString(v) }

// The embedded catalog is also the prompt. Only typed properties present in
// the node schema and listed for this primitive can reach the renderer.
func (s *Service) styles(n node) bool {
	props := map[string]string{"direction": n.Direction, "gap": n.Gap, "align": n.Align, "justify": n.Justify, "surface": n.Surface, "padding": n.Padding, "variant": n.Variant, "tone": n.Tone}
	if n.Columns != 0 {
		props["columns"] = strconv.Itoa(n.Columns)
	}
	if n.Clamp != nil {
		switch c := n.Clamp.(type) {
		case float64:
			props["clamp"] = strconv.FormatFloat(c, 'f', -1, 64)
		case string:
			if c != "none" {
				return false
			}
			props["clamp"] = c
		default:
			return false
		}
	}
	for _, line := range strings.Split(s.design, "\n") {
		if !strings.HasPrefix(line, "    "+n.Type+" ") {
			continue
		}
		for _, field := range strings.Fields(line)[1:] {
			k, vals, _ := strings.Cut(field, "=")
			if props[k] != "" && !slices.Contains(strings.Split(vals, "|"), props[k]) {
				return false
			}
			delete(props, k)
		}
	}
	for _, v := range props {
		if v != "" {
			return false
		}
	}
	if n.Label != "" && (n.Type != "Progress" || !plain(n.Label)) || n.Description != "" && (n.Type != "EmptyState" || !plain(n.Description)) {
		return false
	}
	return true
}

func (s *Service) registry(raw string) (permits, error) {
	p := permits{queries: map[string]bool{}}
	var tree widget
	if strict(raw, &tree) != nil || tree.Version != "widget.v1" || tree.Theme != "v2-b" {
		return p, invalid
	}
	count := 0
	list := false
	var valid func(node, int) bool
	valid = func(n node, depth int) bool {
		count++
		if depth > 8 || count > 64 || !s.styles(n) || n.Token != "" && (!tokenName.MatchString(n.Token) || !strings.Contains(strings.Split(s.design, "Overlay and refresh")[0], "\n  "+n.Token+": ")) {
			return false
		}
		if len(n.Children) > 0 && (n.Type == "List" || n.Type == "EmptyState") {
			if len(n.Children) != 1 || n.Children[0].Type != "ActionButton" || n.Type == "List" && n.Query != "openWork" || !valid(n.Children[0], depth+1) {
				return false
			}
		} else if len(n.Children) > 0 {
			if n.Type != "Stack" && n.Type != "Card" && n.Type != "Grid" || n.Query+n.Text+n.Action != "" {
				return false
			}
			for _, c := range n.Children {
				if !valid(c, depth+1) {
					return false
				}
			}
			return true
		}
		switch n.Type {
		case "Text", "Badge", "EmptyState":
			return plain(n.Text) && n.Query+n.Action == ""
		case "List", "Progress":
			if n.Type == "List" && n.Query == "openWork" {
				list = true
			}
			if _, ok := queries[n.Query]; !ok || n.Action+n.Text != "" {
				return false
			}
			p.queries[n.Query] = true
			return true
		case "ActionButton":
			p.complete = true
			return n.Action == "complete" && n.Query == "openWork" && n.Text == ""
		}
		return false
	}
	if !valid(tree.Root, 1) || p.complete && !list {
		return p, invalid
	}
	return p, nil
}

var tokenName = regexp.MustCompile("^--cd-[a-z-]+$")

func (s *Service) ValidateWidget(tree string) error { _, err := s.registry(tree); return err }
func (s *Service) Design() string                   { return s.design }

type Placement struct {
	OpID         string `json:"opId"`
	CanvasID     string `json:"canvasId"`
	BaseRevision int64  `json:"baseRevision"`
	WidgetID     string `json:"widgetId"`
	Bounds       Box    `json:"bounds"`
	Tree         string `json:"tree"`
	RestoreRev   int64  `json:"restoreRev"`
	Confirmed    bool   `json:"confirmed"`
}
type WidgetVersion struct {
	WidgetRev int64  `json:"widgetRev"`
	Tree      string `json:"tree"`
}

func (s *Service) PlaceWidget(p Placement) (int64, error) {
	if !p.Confirmed || p.RestoreRev < 0 || (p.Tree == "") != (p.RestoreRev > 0) {
		return 0, invalid
	}
	e := Element{ID: p.WidgetID, Bounds: p.Bounds, Kind: "widget", WidgetRev: p.BaseRevision + 1}
	c := Command{OpID: p.OpID, CanvasID: p.CanvasID, BaseRevision: p.BaseRevision, Action: "edit", Put: []Element{e}}
	return s.apply(c, p, func(tx *sql.Tx, _ *Command) error {
		if p.RestoreRev > 0 {
			if err := tx.QueryRow("SELECT tree FROM canvas_widget WHERE canvas_id=? AND element_id=? AND rev=?", p.CanvasID, p.WidgetID, p.RestoreRev).Scan(&p.Tree); err != nil {
				return err
			}
		}
		if err := s.ValidateWidget(p.Tree); err != nil {
			return err
		}
		_, err := tx.Exec("INSERT INTO canvas_widget VALUES(?,?,?,?)", p.CanvasID, p.WidgetID, e.WidgetRev, p.Tree)
		return err
	})
}
func (s *Service) WidgetHistory(board, id string) (out []WidgetVersion, err error) {
	err = s.transaction(func(tx *sql.Tx) (result error) {
		rows, e := tx.Query("SELECT rev,tree FROM canvas_widget WHERE canvas_id=? AND element_id=? ORDER BY rev DESC", board, id)
		if e != nil {
			return e
		}
		defer func() { result = errors.Join(result, rows.Close()) }()
		for rows.Next() {
			var v WidgetVersion
			if e = rows.Scan(&v.WidgetRev, &v.Tree); e != nil {
				return e
			}
			if e = s.ValidateWidget(v.Tree); e != nil {
				return e
			}
			out = append(out, v)
		}
		return rows.Err()
	})
	return
}
