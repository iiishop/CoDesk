// Package connector owns durable external intent, confirmation and observation.
// Adapters only translate validated requests and remote responses.
package connector

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/events"
	"github.com/iiishop/CoDesk/internal/store"
)

const (
	SyncItems    = "sync_items"
	DispatchWork = "dispatch_work"
	EmitEvents   = "emit_events"
)

var unsupported = errors.New("unsupported_connector_capability")

type Metadata struct {
	ProviderID   string   `json:"providerId"`
	DisplayName  string   `json:"displayName"`
	Capabilities []string `json:"capabilities"`
	Development  bool     `json:"development"`
	IDFormat     string   `json:"idFormat"`
}
type Link struct{ ID, Identifier string }
type Adapter interface {
	Metadata() Metadata
	Valid(Config) bool
	ValidDispatch(Dispatch) bool
	Probe(Config) error
	// Submit must call reserve exactly once immediately before the irreversible write.
	Submit(a Execution, reserve func() error) (Link, error)
	Find(Execution) (Link, error)
	Fetch(Execution) (Snapshot, error)
}

type Registry struct {
	providers map[string]*Service
	list      []Metadata
}

func New(ctx context.Context, db *store.DB, engine *events.Engine, adapters ...Adapter) *Registry {
	r := &Registry{providers: make(map[string]*Service), list: []Metadata{}}
	for _, a := range adapters {
		m := a.Metadata()
		if m.ProviderID == "" || m.ProviderID == "local" || r.providers[m.ProviderID] != nil {
			panic("invalid connector registration")
		}
		m.Capabilities = slices.Clone(m.Capabilities)
		r.providers[m.ProviderID] = &Service{ctx: ctx, db: db, engine: engine, adapter: a, meta: m, next: make(map[string]time.Time)}
		r.list = append(r.list, m)
	}
	return r
}
func (r *Registry) List() []Metadata {
	out := slices.Clone(r.list)
	for i := range out {
		out[i].Capabilities = slices.Clone(out[i].Capabilities)
	}
	return out
}
func (r *Registry) Provider(id string) (*Service, error) {
	s := r.providers[id]
	if s == nil {
		return nil, errors.New("connector_not_found")
	}
	return s, nil
}
func (r *Registry) Run() {
	var wg sync.WaitGroup
	for _, s := range r.providers {
		if slices.Contains(s.meta.Capabilities, SyncItems) {
			wg.Go(s.Run)
		}
	}
	wg.Wait()
}
