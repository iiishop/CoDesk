package workspace

import (
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"github.com/iiishop/CoDesk/internal/access"
	"github.com/iiishop/CoDesk/internal/modelconfig"
	"slices"
	"strings"
)

type AccessItem struct {
	Ref        access.Ref `json:"ref"`
	Label      string     `json:"label"`
	Selectable bool       `json:"selectable"`
}
type AccessIdentity struct {
	MemberIDs []string        `json:"memberIds,omitempty"`
	Selector  access.Selector `json:"selector"`
	Label     string          `json:"label"`
}
type AccessBinding struct {
	Ref      access.Ref `json:"ref"`
	Scopes   []string   `json:"scopes"`
	Override *[]string  `json:"override"`
	AI       string     `json:"ai"`
	Models   []string   `json:"models"`
}
type AccessDraft struct {
	Version  string              `json:"version"`
	Scopes   []access.Scope      `json:"scopes"`
	Bindings []AccessBinding     `json:"bindings"`
	Projects []access.Membership `json:"projects"`
}
type DisclosureCatalog struct {
	Draft      AccessDraft      `json:"draft"`
	Items      []AccessItem     `json:"items"`
	Identities []AccessIdentity `json:"identities"`
	Channel    string           `json:"channel"`
	Model      string           `json:"model"`
}
type ScopeSuggestion struct {
	Scope      access.Scope `json:"scope"`
	Refs       []access.Ref `json:"refs"`
	Unresolved []string     `json:"unresolved"`
}
type AccessPreview struct {
	Token   string          `json:"token"`
	Changes []access.Change `json:"changes"`
}
type ReportRequest struct {
	Version   string       `json:"version"`
	Refs      []access.Ref `json:"refs"`
	Audience  []string     `json:"audience"`
	Confirmed bool         `json:"confirmed"`
	Channel   string       `json:"channel"`
}
type AudienceReport struct {
	Token    string       `json:"token"`
	Audience []string     `json:"audience"`
	Body     string       `json:"body"`
	Sources  []access.Ref `json:"sources"`
}

func (a *Agent) AccessCatalog() (DisclosureCatalog, error) {
	return a.accessCatalog(nil)
}

// Keep original names private and tied to the same membership and item snapshot.
func (a *Agent) accessCatalog(original map[access.Selector]string) (DisclosureCatalog, error) {
	var c DisclosureCatalog
	o, channel, model, err := a.disclosureOwner()
	if err != nil {
		return c, access.ErrRestricted
	}
	c.Channel, c.Model = channel.ID, model
	err = o.Inspect(a.s.ctx, func(tx *sql.Tx, p access.Policy, v string, m map[access.Selector][]string) (err error) {
		c.Draft = AccessDraft{Version: v, Scopes: p.Scopes, Projects: p.Projects}
		for _, b := range p.Bindings {
			x := AccessBinding{Ref: b.Ref, Scopes: b.Scopes, AI: b.AI, Models: b.Models}
			if b.Override != nil {
				x.Override = &b.Override
			}
			c.Draft.Bindings = append(c.Draft.Bindings, x)
		}
		if err := c.loadIdentities(tx, m, original); err != nil {
			return err
		}
		return catalogItems(a.s.ctx, tx, &c)
	})
	if err != nil {
		return DisclosureCatalog{}, access.ErrRestricted
	}
	return c, nil
}
func (a *Agent) disclosureOwner() (*access.Owner, access.Channel, string, error) {
	opts, has, key, e := a.config.Target(a.s.ctx)
	var ch access.Channel
	var label string
	if has {
		ch.ID = channelID(opts, key)
		label = opts.Model + " · " + opts.BaseURL
		return access.New(a.s.db, adapters(), ch), ch, label, e
	}
	return access.New(a.s.db, adapters()), ch, label, e
}

// The old aggregate requests cannot attest complete fragment lineage.
// Keep the desktop signatures for existing clients. No fallbacks to
// unfiltered prompts, cached vectors or stored chat history.
func (a *Agent) Generate(generation int64, kind string) (AgentRun, error) {
	return AgentRun{}, access.ErrRestricted
}

func (a *Agent) Embed(req EmbedRequest) (Retrieval, error) {
	if req.Confirmed {
		return Retrieval{}, access.ErrRestricted
	}
	return a.legacyEmbed(req)
}

// Reserve even superseded labels so a copied name cannot take over a
// previously ambiguous suggestion. Each identity enters the queue once.
func distinguishIdentities(ids []AccessIdentity) {
	key := func(label string) string { return strings.Join(strings.Fields(label), " ") }
	// Roles sharing an organization ID need a stable tie-breaker.
	slices.SortStableFunc(ids, func(a, b AccessIdentity) int { return strings.Compare(a.Selector.Title, b.Selector.Title) })
	owners := map[string][]int{}
	for i, item := range ids {
		k := key(item.Label)
		owners[k] = append(owners[k], i)
	}
	var pending []int
	for _, item := range ids {
		k := key(item.Label)
		if matches := owners[k]; len(matches) > 1 {
			pending = append(pending, matches...)
			owners[k] = nil
		}
	}
	for len(pending) > 0 {
		item := &ids[pending[0]]
		pending = pending[1:]
		label := item.Label + " · " + item.Selector.ID
		for n := 2; ; n++ {
			k := key(label)
			matches, reserved := owners[k]
			owners[k] = nil
			if !reserved {
				item.Label = label
				break
			}
			pending = append(pending, matches...)
			label = fmt.Sprintf("%s · %d · %s", item.Label, n, item.Selector.ID)
		}
	}
}

func channelID(opts modelconfig.Options, key [32]byte) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%q/%q/%q/%x", opts.Provider, opts.BaseURL, opts.Model, key))))
}

func (c *DisclosureCatalog) loadIdentities(tx *sql.Tx, m map[access.Selector][]string, original map[access.Selector]string) (err error) {
	rows, e := tx.Query("SELECT kind,id,name FROM entity WHERE deleted=0 AND redirect_to IS NULL AND kind!='topic' ORDER BY id")
	if e != nil {
		return e
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		var sel access.Selector
		var label string
		if e = rows.Scan(&sel.Kind, &sel.ID, &label); e != nil {
			return e
		}
		c.Identities = append(c.Identities, AccessIdentity{m[sel], sel, label})
		if sel.Kind == "organization" {
			for k, ids := range m {
				if k.Kind == "role" && k.ID == sel.ID {
					if len(ids) != 1 {
						ids = nil
					}
					c.Identities = append(c.Identities, AccessIdentity{ids, k, label + " · " + k.Title})
				}
			}
		}
	}
	if e = rows.Err(); e != nil {
		return e
	}
	if original != nil {
		for _, identity := range c.Identities {
			original[identity.Selector] = identity.Label
		}
	}
	distinguishIdentities(c.Identities)
	slices.SortFunc(c.Identities, func(x, y AccessIdentity) int { return strings.Compare(x.Label, y.Label) })
	return nil
}
