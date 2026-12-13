package events

type ReminderRules struct {
	Version    int64    `json:"version"`
	Enabled    bool     `json:"enabled"`
	Brief      bool     `json:"brief"`
	BriefTime  string   `json:"briefTime"`
	Time       string   `json:"time"`
	LeadDays   int      `json:"leadDays"`
	Repeat     string   `json:"repeat"`
	Scope      string   `json:"scope"`
	Conditions []string `json:"conditions"`
}
type Reminder struct {
	WorkID    string `json:"workId"`
	Revision  int64  `json:"revision"`
	Title     string `json:"title"`
	Condition string `json:"condition"`
	Reason    string `json:"reason"`
	Next      string `json:"next"`
	Date      string `json:"date"`
	WaitIndex int    `json:"waitIndex"`
	EventID   string `json:"eventId"`
	Evidence  string `json:"evidence"`
}
type Board struct {
	Day      string     `json:"day"`
	BriefDay string     `json:"briefDay"`
	Items    []Reminder `json:"items"`
	Brief    []Reminder `json:"brief"`
}

func (e *Engine) ReminderRules() (ReminderRules, error) { return ReminderRules{}, unavailable }
func (e *Engine) SaveReminderRules(r ReminderRules) (ReminderRules, error) {
	return ReminderRules{}, unavailable
}
func (e *Engine) ReminderBoard() (Board, error) { return Board{}, unavailable }
