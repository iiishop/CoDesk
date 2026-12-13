package workspace

import "github.com/iiishop/CoDesk/internal/access"

type AccessItem struct {
	Ref        access.Ref `json:"ref"`
	Label      string     `json:"label"`
	Selectable bool       `json:"selectable"`
}
type AccessIdentity struct {
	Selector access.Selector `json:"selector"`
	Label    string          `json:"label"`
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
	return DisclosureCatalog{}, access.ErrRestricted
}
func (a *Agent) SuggestScope(description string) (ScopeSuggestion, error) {
	return ScopeSuggestion{}, access.ErrRestricted
}
func (a *Agent) PreviewAccess(draft AccessDraft) (AccessPreview, error) {
	return AccessPreview{}, access.ErrRestricted
}
func (a *Agent) ConfirmAccess(token string) error { return access.ErrRestricted }
func (a *Agent) GenerateReport(request ReportRequest) (AudienceReport, error) {
	return AudienceReport{}, access.ErrRestricted
}
func (a *Agent) ViewReport(token string) (AudienceReport, error) {
	return AudienceReport{}, access.ErrRestricted
}
func (a *Agent) ExportReport(token string) (string, error) { return "", access.ErrRestricted }
