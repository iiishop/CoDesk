package workspace

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/modelconfig"
	"github.com/iiishop/CoDesk/internal/pi"
)

type Agent struct {
	completeWork func(*sql.Tx, Ref) error
	inputs       chatInputs
	chatClock    func() time.Time
	disclosure   disclosureState
	chats        sync.Map
	embedding    sync.Mutex
	nextEmbed    time.Time
	s            *Service
	config       modelconfig.Store
	bridge       func() *pi.Bridge
	mu           sync.Mutex // Serializes page version changes and model configuration writes.
	page         ContextSnapshot
}

func NewAgent(s *Service, root string, bridge func() *pi.Bridge) (*Agent, error) {
	return NewAgentWithWork(s, root, bridge, nil)
}

func NewAgentWithWork(s *Service, root string, bridge func() *pi.Bridge, complete func(*sql.Tx, Ref) error) (*Agent, error) {
	a := &Agent{completeWork: complete, chatClock: time.Now, s: s, bridge: bridge, config: modelconfig.Store{Root: root, DB: s.db}}
	if s.db == nil {
		return a, nil
	}
	return a, s.transaction(func(tx *sql.Tx) error {
		if err := initChatHistory(tx); err != nil {
			return err
		}
		if err := initFlow(tx); err != nil {
			return err
		}
		if err := initScopes(tx); err != nil {
			return err
		}
		return a.invalidate(tx)
	})
}

type PageContext struct {
	SchemaVersion int `json:"schemaVersion"`
	Ref           Ref `json:"ref"`
}

type ContextSnapshot struct {
	PageContext
	Generation int64  `json:"generation"`
	Label      string `json:"label"`
}

type ModelSettings struct {
	Provider       string `json:"provider"`
	BaseURL        string `json:"baseUrl"`
	Model          string `json:"model"`
	SupportsVision *bool  `json:"supportsVision,omitempty"`
	APIKey         string `json:"apiKey"`
	ClearKey       bool   `json:"clearKey"`
}

type ModelStatus struct {
	Provider       string `json:"provider"`
	BaseURL        string `json:"baseUrl"`
	Model          string `json:"model"`
	SupportsVision *bool  `json:"supportsVision,omitempty"`
	HasKey         bool   `json:"hasKey"`
	State          string `json:"state"`
}

func (cfg ModelSettings) options() modelconfig.Options {
	return modelconfig.Options{Provider: cfg.Provider, BaseURL: cfg.BaseURL, Model: cfg.Model, SupportsVision: cfg.SupportsVision}
}

func (a *Agent) GetModelConfig() (ModelStatus, error) {
	options, hasKey, err := a.config.Public(a.s.ctx)
	if err != nil {
		return ModelStatus{}, err
	}
	return a.modelStatus(options, hasKey), nil
}

func (a *Agent) modelStatus(o modelconfig.Options, hasKey bool) ModelStatus {
	status := ModelStatus{Provider: o.Provider, BaseURL: o.BaseURL, Model: o.Model, SupportsVision: o.SupportsVision, HasKey: hasKey, State: "ready"}
	switch b := a.bridge(); {
	case !hasKey:
		status.State = "needs_model"
	case b == nil || !b.Alive():
		status.State = "needs_runtime"
	}
	return status
}

func (a *Agent) SetModelConfig(input ModelSettings) (ModelStatus, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.inputs.stopLinks()
	if a.s.db == nil {
		return ModelStatus{}, errors.New("model settings are unavailable")
	}
	options, hasKey, payload, err := a.config.Prepare(a.s.ctx, input.options(), input.APIKey, input.ClearKey)
	if err != nil {
		return ModelStatus{}, err
	}
	if err := a.s.transaction(func(tx *sql.Tx) error {
		if err := a.invalidate(tx); err != nil {
			return err
		}
		if err := a.config.Commit(a.s.ctx, tx, payload); err != nil {
			return err
		}
		return clearEmbeddingSpaces(a.s.ctx, tx)
	}); err != nil {
		return ModelStatus{}, err
	}
	a.disclosure = disclosureState{}
	return a.modelStatus(options, hasKey), nil
}

func (a *Agent) TestModelConfig(input ModelSettings) error {
	if input.ClearKey {
		return errors.New("enter an API key to test the connection")
	}
	model, err := a.config.Resolve(a.s.ctx, input.options(), input.APIKey)
	if err != nil {
		return err
	}
	bridge := a.bridge()
	if bridge == nil || !bridge.Alive() {
		return errors.New("model test requires the Node and Pi runtime")
	}
	ctx, cancel := context.WithTimeout(a.s.ctx, 16*time.Second)
	defer cancel()
	return bridge.TestModel(ctx, model)
}

func (a *Agent) invalidate(tx *sql.Tx) error {
	if _, err := tx.ExecContext(a.s.ctx, `UPDATE agent_run SET state='superseded'
		WHERE id=(SELECT run_id FROM active_agent_run WHERE singleton=1) AND state IN ('running','ready')`); err != nil {
		return err
	}
	_, err := tx.ExecContext(a.s.ctx, "DELETE FROM active_agent_run")
	return err
}

func (a *Agent) SyncContext(page PageContext) (ContextSnapshot, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if page.SchemaVersion != 1 {
		return ContextSnapshot{}, errors.New("unsupported UI context schema")
	}
	snapshot := ContextSnapshot{PageContext: page, Generation: a.page.Generation + 1}
	err := a.s.transaction(func(tx *sql.Tx) error {
		switch page.Ref.Kind {
		case "":
			if page.Ref != (Ref{}) {
				return errors.New("invalid empty page context")
			}
		case "entity", "exchange", "document", "commitment":
			if err := a.s.check(tx, page.Ref); err != nil {
				return err
			}
			if page.Ref.Kind == "entity" {
				e, err := a.s.entity(tx, page.Ref.ID)
				if err != nil {
					return err
				}
				snapshot.Ref, snapshot.Label = e.Ref, e.Name
			} else if page.Ref.Kind == "commitment" {
				c, err := scanCommitment(tx.QueryRowContext(a.s.ctx, commitmentRows+" AND cm.id=?", page.Ref.ID))
				if err != nil {
					return err
				}
				snapshot.Label = truncate(c.Body, 512)
			} else {
				err := tx.QueryRowContext(a.s.ctx, "SELECT title FROM search_projection WHERE kind=? AND id=?", page.Ref.Kind, page.Ref.ID).Scan(&snapshot.Label)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
			}
		default:
			return errors.New("unsupported UI context entity")
		}
		if snapshot.Ref == a.page.Ref && a.page.Generation != 0 {
			snapshot.Generation = a.page.Generation
			return nil
		}
		return a.invalidate(tx)
	})
	if err != nil {
		return ContextSnapshot{}, err
	}
	a.page = snapshot
	return snapshot, nil
}

func (a *Agent) GetContext() ContextSnapshot {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.page
}

type AgentRun struct {
	ID               string     `json:"id"`
	Revision         int64      `json:"revision"`
	Generation       int64      `json:"generation"`
	Kind             string     `json:"kind"`
	Proposals        []Proposal `json:"proposals"`
	InvalidProposals int        `json:"invalidProposals"`
}

func (a *Agent) prepare(generation int64, kind string) (AgentRun, pi.Prompt, pi.ModelConfig, *pi.Bridge, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	var run AgentRun
	var prompt pi.Prompt
	if generation == 0 || generation != a.page.Generation || a.page.Ref.ID == "" {
		return run, prompt, pi.ModelConfig{}, nil, ErrConflict
	}
	bridge := a.bridge()
	if bridge == nil || !bridge.Alive() {
		return run, prompt, pi.ModelConfig{}, nil, errors.New("personal agent is offline; set up the Node runtime")
	}
	config, err := a.config.Resolve(a.s.ctx, modelconfig.Options{}, "")
	if err != nil {
		return run, prompt, config, nil, err
	}
	source := a.page.Ref
	run = AgentRun{ID: rand.Text(), Generation: generation, Kind: kind, Proposals: []Proposal{}}
	err = a.s.transaction(func(tx *sql.Tx) error {
		if err := a.s.check(tx, source); err != nil {
			return err
		}
		input, deps, err := a.prompt(tx, source, kind)
		if err != nil {
			return err
		}
		prompt = input
		if err = a.invalidate(tx); err != nil {
			return err
		}
		if err = tx.QueryRowContext(a.s.ctx, "SELECT coalesce(max(revision),0)+1 FROM agent_run").Scan(&run.Revision); err != nil {
			return err
		}
		_, err = tx.ExecContext(a.s.ctx, "INSERT INTO agent_run VALUES (?,?,?,?,?,?,?,?, 'running')",
			run.ID, generation, bridge.Epoch(), run.Revision, kind, source.Kind, source.ID, source.Revision)
		if err != nil {
			return err
		}
		for _, ref := range deps {
			if _, err = tx.ExecContext(a.s.ctx, "INSERT OR IGNORE INTO agent_run_source VALUES (?,?,?,?)", run.ID, ref.Kind, ref.ID, ref.Revision); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(a.s.ctx, "INSERT INTO active_agent_run VALUES (1,?)", run.ID)
		return err
	})
	return run, prompt, config, bridge, err
}

func (a *Agent) active(tx *sql.Tx, id string, revision int64, epoch, state string) (Ref, error) {
	var source Ref
	err := tx.QueryRowContext(a.s.ctx, `SELECT source_kind,source_id,source_revision FROM agent_run r
		JOIN active_agent_run a ON r.id=a.run_id AND a.singleton=1
		WHERE r.id=? AND r.revision=? AND r.host_epoch=? AND r.state=?`, id, revision, epoch, state).
		Scan(&source.Kind, &source.ID, &source.Revision)
	if errors.Is(err, sql.ErrNoRows) {
		return Ref{}, ErrConflict
	}
	if err != nil {
		return Ref{}, err
	}
	return source, asConflict(a.s.check(tx, source))
}

func asConflict(err error) error {
	if errors.Is(err, ErrNotFound) {
		return ErrConflict
	}
	return err
}

func (a *Agent) legacyGenerate(generation int64, kind string) (AgentRun, error) {
	run, prompt, model, bridge, err := a.prepare(generation, kind)
	if err != nil {
		return AgentRun{}, err
	}
	ctx, cancel := context.WithTimeout(a.s.ctx, 45*time.Second)
	defer cancel()
	authority := func() bool {
		if a.bridge() != bridge {
			return false
		}
		return a.s.transaction(func(tx *sql.Tx) error {
			_, err := a.active(tx, run.ID, run.Revision, bridge.Epoch(), "running")
			return err
		}) == nil
	}
	text, err := bridge.Generate(ctx, run.ID, run.Revision, model, prompt, authority)
	if err == nil {
		a.mu.Lock()
		if a.bridge() != bridge {
			err = ErrConflict
		} else {
			err = a.complete(&run, bridge.Epoch(), text)
		}
		a.mu.Unlock()
	}
	if err != nil {
		_, persistErr := a.s.db.ExecContext(a.s.ctx, "UPDATE agent_run SET state='failed' WHERE id=? AND state='running'", run.ID)
		if errors.Is(err, pi.ErrStaleRevision) {
			err = ErrConflict
		}
		if persistErr != nil {
			err = errors.Join(err, persistErr)
		}
		return AgentRun{}, err
	}
	return run, nil
}
