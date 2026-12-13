// Package access enforces workspace policy at the trusted Go host boundary.
// Never expose Owner, resolvers, processing callbacks or raw SQL to tools.
package access

import (
	"context"
	"database/sql"
	"errors"
	"maps"
	"time"

	"github.com/iiishop/CoDesk/internal/store"
)

var ErrRestricted = errors.New("restricted")

type Ref struct {
	Kind     string `json:"kind"`
	ID       string `json:"id"`
	Revision int64  `json:"revision"`
	Part     string `json:"part,omitempty"`
}
type Selector struct {
	Kind  string `json:"kind"`
	ID    string `json:"id"`
	Title string `json:"title,omitempty"`
}
type Scope struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Description string     `json:"description,omitempty"`
	Include     []Selector `json:"include"`
	Exclude     []Selector `json:"exclude"`
}
type Binding struct {
	Ref    Ref      `json:"ref"`
	Scopes []string `json:"scopes"`
	// nil uses scope intersection. An explicit empty list means owner only.
	Override []string `json:"override"`
	AI       string   `json:"ai"`
	Models   []string `json:"models,omitempty"`
}
type Membership struct {
	Project string    `json:"project"`
	Person  string    `json:"person"`
	From    time.Time `json:"from"`
	Until   time.Time `json:"until"`
}
type Policy struct {
	Scopes   []Scope      `json:"scopes"`
	Bindings []Binding    `json:"bindings"`
	Projects []Membership `json:"projects"`
}
type Channel struct {
	ID    string
	Local bool
}
type Action string

const (
	Read    Action = "read"
	Write   Action = "write"
	Private Action = "private"
	Report  Action = "report"
)

type Request struct {
	Action   Action
	Audience []string
	Channel  string
}
type Decision struct {
	Allowed bool
	Reason  string
	Version string
	Content []Ref
}

// Resolver verifies exact live identity and revision and supplies ALL edges.
// Load must return one atomic fragment, never the enclosing aggregate.
type Resolver func(context.Context, *sql.Tx, Ref) (Node, error)
type Node struct {
	Parent  *Ref
	Sources []Ref
	Load    func() (string, error)
}
type Gate struct {
	db        *store.DB
	resolvers map[string]Resolver
	channels  map[string]Channel
	now       func() time.Time
}
type ownerGate = Gate
type Owner struct{ *ownerGate }

func (o *Owner) Decisions() *Gate { return o.ownerGate }

func New(db *store.DB, adapters map[string]Resolver, channels ...Channel) *Owner {
	g := &Gate{db, maps.Clone(adapters), map[string]Channel{}, time.Now}
	if g.resolvers == nil {
		g.resolvers = map[string]Resolver{}
	}
	g.resolvers["document"] = document
	g.resolvers["paragraph"] = document
	for _, c := range channels {
		if _, ok := g.channels[c.ID]; ok || c.ID == "" {
			panic("invalid processing channel")
		}
		g.channels[c.ID] = c
	}
	return &Owner{g}
}

type Change struct {
	Ref    Ref      `json:"ref"`
	Before []string `json:"before"`
	After  []string `json:"after"`
}
type Preview struct {
	inherited     []Ref
	edges         map[Ref][]Ref
	Changes       []Change
	owner         *Owner
	pending       string
	version, body string
}
type Result struct {
	edges         map[Ref][]Ref
	gate          *Gate
	request       Request
	refs          []Ref
	version, body string
}
