package workspace

import "strings"

func (c *conversation) partyName(id string) string {
	if strings.HasPrefix(id, "@") {
		for _, p := range c.items {
			if p.Kind == "entity" && "@"+p.ID == id {
				return p.Title
			}
		}
	} else {
		for _, h := range c.result.Evidence.Objects {
			if h.Ref.Kind == "entity" && h.Ref.ID == id {
				return h.Title
			}
		}
	}
	return ""
}

func (c *conversation) supportsCommitment(i BatchItem) bool {
	from, to := c.partyName(i.PromisorID), c.partyName(i.PromiseeID)
	return from != "" && to != "" && from != to && strings.Contains(c.question, i.Body)
}
