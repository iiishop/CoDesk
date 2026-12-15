package workspace

import (
	"database/sql"
	"errors"
	"github.com/iiishop/CoDesk/internal/access"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const MaxMarkdown = 4 * 1024 * 1024

type DocumentDraft struct {
	Ref      Ref    `json:"ref"`
	Title    string `json:"title"`
	Markdown string `json:"markdown"`
}

type Document struct {
	DocumentDraft
	RecordedAt string `json:"recordedAt"`
}

type MarkdownFile struct {
	Filename string `json:"filename"`
	Markdown string `json:"markdown"`
}

func (s *Service) SaveDocument(draft DocumentDraft) (out Document, err error) {
	err = s.documentTransaction(s.ctx, func(tx *sql.Tx) error {
		out, err = s.saveDocument(tx, draft)
		return err
	})
	return
}

func (s *Service) saveDocument(tx *sql.Tx, draft DocumentDraft) (Document, error) {
	if !required(draft.Title, 512) || len(draft.Markdown) > MaxMarkdown || !utf8.ValidString(draft.Markdown) {
		return Document{}, errors.New("invalid Markdown document")
	}
	ref, err := s.next(tx, draft.Ref, "document")
	if err != nil {
		return Document{}, err
	}
	draft.Ref, draft.Title = ref, strings.TrimSpace(draft.Title)
	recorded := now()
	_, err = tx.ExecContext(s.ctx, `INSERT INTO document(id,revision) VALUES (?,?) ON CONFLICT(id)
		DO UPDATE SET revision=excluded.revision`, ref.ID, ref.Revision)
	if err != nil {
		return Document{}, err
	}
	_, err = tx.ExecContext(s.ctx, "INSERT INTO document_revision VALUES (?,?,?,?,?)",
		ref.ID, ref.Revision, draft.Title, draft.Markdown, recorded)
	if err != nil {
		return Document{}, err
	}
	return Document{draft, recorded}, s.refreshIndex(tx, ref)
}

const documentRows = `SELECT r.document_id,r.revision,r.title,r.markdown,r.recorded_at FROM document d
	JOIN document_revision r ON d.id=r.document_id WHERE d.deleted=0`

type scanner interface{ Scan(...any) error }

func scanDocument(row scanner) (doc Document, err error) {
	doc.Ref.Kind = "document"
	err = row.Scan(&doc.Ref.ID, &doc.Ref.Revision, &doc.Title, &doc.Markdown, &doc.RecordedAt)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return
}

func (s *Service) document(tx *sql.Tx, id string, revision int64) (Document, error) {
	return scanDocument(tx.QueryRowContext(s.ctx, documentRows+` AND d.id=?
		AND r.revision=CASE WHEN ?=0 THEN d.revision ELSE ? END`, id, revision, revision))
}

func (s *Service) GetDocument(id string, revision int64) (out Document, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		out, err = s.document(tx, id, revision)
		return err
	})
	return
}

type DocumentSummary struct {
	Ref        Ref    `json:"ref"`
	Title      string `json:"title"`
	RecordedAt string `json:"recordedAt"`
}

func (s *Service) ListDocuments() (out []DocumentSummary, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		rows, queryErr := tx.QueryContext(s.ctx, `SELECT d.id,d.revision,r.title,r.recorded_at
			FROM document d JOIN document_revision r ON r.document_id=d.id AND r.revision=d.revision
			WHERE d.deleted=0 ORDER BY r.recorded_at DESC,d.id`)
		if queryErr != nil {
			return queryErr
		}
		out, err = collect(rows, func(row *sql.Rows) (item DocumentSummary, scanErr error) {
			item.Ref.Kind = "document"
			scanErr = row.Scan(&item.Ref.ID, &item.Ref.Revision, &item.Title, &item.RecordedAt)
			return
		})
		return err
	})
	return
}

func (s *Service) DocumentHistory(id string) (out []Document, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(s.ctx, documentRows+" AND d.id=? ORDER BY r.revision DESC", id)
		if err != nil {
			return err
		}
		out, err = collect(rows, func(row *sql.Rows) (Document, error) { return scanDocument(row) })
		return err
	})
	return
}

func (s *Service) ImportMarkdown(file MarkdownFile) (Document, error) {
	base := filepath.Base(strings.ReplaceAll(file.Filename, "\\", "/"))
	if !strings.EqualFold(filepath.Ext(base), ".md") {
		return Document{}, errors.New("expected a .md file")
	}
	body, _, err := extract(s.ctx, ".md", []byte(file.Markdown))
	if err != nil {
		return Document{}, err
	}
	return s.SaveDocument(DocumentDraft{Title: strings.TrimSuffix(base, filepath.Ext(base)), Markdown: body})
}

func (s *Service) ExportMarkdown(id string, revision int64) (MarkdownFile, error) {
	// This is the owner's local copy. Audience exports use ExportReport.
	var doc Document
	o := access.New(s.db, adapters())
	err := o.Inspect(s.ctx, func(tx *sql.Tx, _ access.Policy, v string, _ map[access.Selector][]string) error {
		if revision == 0 {
			if e := tx.QueryRow("SELECT revision FROM document WHERE id=?", id).Scan(&revision); e != nil {
				return e
			}
		}
		if e := o.CheckTx(s.ctx, tx, access.Request{Action: access.Read}, access.Ref{Kind: "document", ID: id, Revision: revision}, v); e != nil {
			return e
		}
		var e error
		doc, e = s.document(tx, id, revision)
		return e
	})
	if err != nil {
		return MarkdownFile{}, access.ErrRestricted
	}
	name := strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`<>:"/\|?*`, r) {
			return '_'
		}
		return r
	}, doc.Title)
	name = strings.Trim(name, " .")
	if name == "" {
		name = "document"
	}
	return MarkdownFile{Filename: name + ".md", Markdown: doc.Markdown}, nil
}
