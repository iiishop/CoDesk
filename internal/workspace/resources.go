package workspace

import (
	"context"
	"database/sql"
	"errors"
	"github.com/iiishop/CoDesk/internal/access"
	"strings"
	"time"
)

// Each fixed query returns id, revision, part, owner label, and ONE value.
// NULL means the node can carry policy but has no safe model representation.
// Never select an aggregate as a fallback for a missing fragment.
type resourceSpec struct{ kind, parent, query string }

var resourceSpecs = append([]resourceSpec{
	{"entity", "", `SELECT id,revision,'',name,NULL FROM entity WHERE deleted=0 AND redirect_to IS NULL`},
	{"field", "entity", `SELECT id,revision,'name',name||' · 名称',name FROM entity WHERE deleted=0 AND redirect_to IS NULL
 UNION ALL SELECT id,revision,'bio',name||' · 简介',bio FROM entity WHERE deleted=0 AND redirect_to IS NULL AND bio<>''
 UNION ALL SELECT e.id,e.revision,'attribute/'||a.rowid,e.name||' · '||a.key,a.value FROM entity e JOIN entity_attribute a ON a.entity_id=e.id WHERE e.deleted=0 AND e.redirect_to IS NULL
 UNION ALL SELECT e.id,e.revision,'contact/'||a.rowid,e.name||' · '||a.kind,a.value FROM entity e JOIN entity_contact a ON a.entity_id=e.id WHERE e.deleted=0 AND e.redirect_to IS NULL
 UNION ALL SELECT e.id,e.revision,'alias/'||a.rowid,e.name||' · 别名',a.alias FROM entity e JOIN entity_alias a ON a.entity_id=e.id WHERE e.deleted=0 AND e.redirect_to IS NULL
 UNION ALL SELECT e.id,e.revision,'affiliation/'||a.rowid,e.name||' · 归属',CASE WHEN a.is_current=1 THEN '现任 · '||a.title END FROM entity e JOIN entity_affiliation a ON a.entity_id=e.id WHERE e.deleted=0 AND e.redirect_to IS NULL`},
	{"relation", "", `SELECT id,revision,'',source_name||' · '||target_name,forward FROM active_organization_relation`},
	{"exchange", "", `SELECT id,revision,'',title,body FROM exchange WHERE deleted=0`},
	{"conversation_message", "", `SELECT id,1,'','原话 · '||id,body FROM conversation_message`},
	{"claim", "", `SELECT id,revision,'',predicate||' · '||id,CASE WHEN status='confirmed' AND changed_status='' AND object_id IS NULL THEN value END FROM claim WHERE deleted=0`},
	{"commitment", "", `SELECT id,revision,'','承诺 · '||id,body FROM commitment WHERE deleted=0`},
	{"work_item", "", `SELECT id,revision,'',title,NULL FROM work_item WHERE deleted=0`},
	{"work_field", "work_item", `SELECT id,revision,'title',title||' · 标题',title FROM work_item WHERE deleted=0
 UNION ALL SELECT id,revision,'goal',title||' · 目标',goal FROM work_item WHERE deleted=0 AND goal<>''
 UNION ALL SELECT id,revision,'acceptance',title||' · 验收',acceptance FROM work_item WHERE deleted=0 AND acceptance<>''`},
	{"canvas", "", `SELECT id,revision,'',title,NULL FROM canvas`},
	{"canvas_element", "canvas", `SELECT c.id,c.revision,e.id,c.title||' · '||e.id,NULL FROM canvas c JOIN canvas_element e ON e.canvas_id=c.id`},
	{"attachment", "document", `SELECT d.id,d.revision,r.hash,r.source,NULL FROM revision r JOIN document d ON d.id=r.doc AND d.revision=r.rev WHERE d.deleted=0`},
	{"knowledge_record", "", `SELECT id,rev,'',title,NULL FROM knowledge_record WHERE state='active'`},
	{"knowledge_field", "knowledge_record", `SELECT r.id,r.rev,f.key,r.title||' · '||f.key,NULL FROM field_value f JOIN knowledge_record r ON r.id=f.record_id AND r.rev=f.rev WHERE r.state='active'`},
	{"summary", "", `SELECT id,revision,'','生成草稿 · '||id,NULL FROM agent_proposal WHERE state='pending'`},
}, assignmentSpecs...)

// The literal self marker is established by the original approved private
// turn. Its source remains mandatory even when only the marker is sent.
// Older generated data without a verifiable origin stays non-selectable.
const selfOrigin = `SELECT m.id FROM object_version v
 JOIN proposal_batch b ON b.id=v.batch AND b.state='applied'
 JOIN agent_chat_receipt r ON r.batch=b.id AND r.state='completed' AND r.sources IN ('null','[]')
 JOIN proposal_item p ON p.batch=v.batch AND p.id=v.item
 JOIN conversation_message m ON m.session_id=v.batch
 WHERE v.kind='entity' AND v.actor='desktop' AND v.rev=1
 AND json_extract(p.payload,'$.title')='本人'
 AND json_extract(p.payload,'$.profile.kind')='person'`

func (spec resourceSpec) rows() string {
	root := spec.kind
	if spec.parent != "" {
		root = spec.parent
	}
	// Legacy generated records have no complete fragment lineage. They
	// remain editable in policy, but cannot supply report text.
	known := ""
	if spec.kind == "field" {
		known = " OR (i.part='name' AND i.payload='本人' AND EXISTS(" + selfOrigin + " AND v.object=i.id))"
	}
	if root == "work_item" {
		known = " OR EXISTS(SELECT 1 FROM assignment_live WHERE work=i.id)"
	}
	return `WITH items(id,rev,part,label,payload) AS (` + spec.query + `)
 SELECT id,rev,part,label,CASE WHEN (NOT EXISTS(SELECT 1 FROM object_version v WHERE v.object=i.id AND v.kind='` + root + `')
 ` + known + ` ) AND NOT EXISTS(SELECT 1 FROM agent_proposal p WHERE p.result_id=i.id AND p.result_kind='` + root + `') THEN payload END AS fragment FROM items i`
}
func adapters() map[string]access.Resolver {
	m := map[string]access.Resolver{}
	for _, spec := range resourceSpecs {
		m[spec.kind] = spec.resolve
	}
	return m
}

func (spec resourceSpec) resolve(ctx context.Context, tx *sql.Tx, r access.Ref) (access.Node, error) {
	var n access.Node
	from := " FROM (" + spec.rows() + ") WHERE id=? AND rev=? AND part=?"
	var available bool
	e := tx.QueryRowContext(ctx, "SELECT fragment IS NOT NULL"+from, r.ID, r.Revision, r.Part).Scan(&available)
	if errors.Is(e, sql.ErrNoRows) {
		// A filtered view cannot prove deletion. Consult the authoritative
		// head (or a durable canvas operation) before removing an old grant.
		root := spec.kind
		if spec.parent != "" {
			root = spec.parent
		}
		var head string
		switch root {
		case "entity", "document", "claim", "commitment", "work_item", "exchange":
			head = "SELECT revision FROM " + root + " WHERE id=?"
		case "relation":
			head = "SELECT revision FROM organization_relation_revision WHERE id=?"
		case "knowledge_record":
			head = "SELECT rev AS revision FROM knowledge_record WHERE id=?"
		case "canvas":
			head = "SELECT revision FROM canvas WHERE id=?1 UNION ALL SELECT revision FROM canvas_op WHERE canvas_id=?1"
		case "summary":
			head = "SELECT revision FROM agent_proposal WHERE id=?"
		default:
			return n, e
		}
		var retired bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM ("+head+") WHERE revision>?)", r.ID, r.Revision).Scan(&retired); err != nil {
			return n, err
		}
		if retired {
			return n, access.RetiredRevision()
		}
	}
	if e != nil {
		return n, e
	}
	if spec.parent != "" {
		n.Parent = &access.Ref{Kind: spec.parent, ID: r.ID, Revision: r.Revision}
	}
	if available {
		n.Load = func() (string, error) {
			var v string
			err := tx.QueryRowContext(ctx, "SELECT fragment"+from, r.ID, r.Revision, r.Part).Scan(&v)
			return v, err
		}
	}
	var query string
	switch r.Kind {
	case "field":
		if available && strings.HasPrefix(r.Part, "affiliation/") {
			return spec.affiliationNode(ctx, tx, r, n)
		}
		if available && strings.HasPrefix(r.Part, "alias/") {
			var from, until string
			if err := tx.QueryRowContext(ctx, "SELECT valid_from,valid_to FROM entity_alias WHERE entity_id=? AND rowid=?", r.ID, strings.TrimPrefix(r.Part, "alias/")).Scan(&from, &until); err != nil {
				return n, err
			}
			if !access.CurrentTerm(time.Now(), from, until) {
				n.Load = nil
			}
		}
		if !available || r.Part != "name" {
			return n, nil
		}
		query = "SELECT 'conversation_message',id,1 FROM (" + selfOrigin + " AND v.object=?1)"
	case "work_item", "work_role", "work_wait", "work_parent", "work_dependency":
		n.Sources, e = assignmentSources(ctx, tx, r)
		return n, e
	case "relation":
		query = `SELECT 'entity',source_id,source_revision FROM active_organization_relation WHERE id=?1 UNION ALL SELECT 'entity',target_id,target_revision FROM active_organization_relation WHERE id=?1`
	case "claim":
		query = `SELECT 'entity',e.id,e.revision FROM claim c JOIN entity e ON e.id IN(c.subject_id,c.object_id,c.project_id) WHERE c.id=?1
 UNION ALL SELECT source_kind,source_id,source_revision FROM evidence JOIN claim_evidence ON evidence.id=evidence_id WHERE claim_id=?1`
	case "commitment":
		query = `SELECT 'entity',e.id,e.revision FROM commitment c JOIN entity e ON e.id IN(c.promisor_id,c.promisee_id) WHERE c.id=?1
 UNION ALL SELECT 'exchange',x.id,x.revision FROM commitment c JOIN exchange x ON x.id=c.exchange_id WHERE c.id=?1
 UNION ALL SELECT source_kind,source_id,source_revision FROM commitment c JOIN evidence e ON e.id IN(c.evidence_id,c.completion_evidence_id) WHERE c.id=?1`
	default:
		return n, nil
	}
	rows, e := tx.QueryContext(ctx, query, r.ID)
	if e != nil {
		return n, e
	}
	n.Sources, e = collect(rows, func(rows *sql.Rows) (access.Ref, error) {
		var ref access.Ref
		if e = rows.Scan(&ref.Kind, &ref.ID, &ref.Revision); e != nil {
			return ref, e
		}
		// Evidence offsets can cross paragraph boundaries. A document root
		// alone cannot authorize a quote from one of its children.
		if ref.Kind == "document" {
			n.Load = nil
		}
		return ref, nil
	})
	return n, e
}
