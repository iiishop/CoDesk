package workspace

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"
)

type ExchangeDraft struct {
	Ref          Ref      `json:"ref"`
	Title        string   `json:"title"`
	Body         string   `json:"body"`
	Context      string   `json:"context"`
	OccurredAt   string   `json:"occurredAt"`
	Participants []string `json:"participants"`
}

func (s *Service) SaveExchange(draft ExchangeDraft) (out ExchangeDraft, err error) {
	defer s.signalReminder()
	err = s.transaction(func(tx *sql.Tx) error { return s.writeExchange(tx, draft, &out, false) })
	return
}
func (s *Service) writeExchange(tx *sql.Tx, draft ExchangeDraft, out *ExchangeDraft, capture bool) error {
	if !required(draft.Title, 512) || len(draft.Body) > MaxMarkdown || len(draft.Context) > 4096 || !capture && len(draft.Participants) == 0 || len(draft.Participants) > 100 {
		return errors.New("invalid exchange title, content or participants")
	}
	ref, e := s.next(tx, draft.Ref, "exchange")
	if e != nil {
		return e
	}
	fallback := now()
	if capture {
		fallback = ""
	}
	draft.OccurredAt, e = date(draft.OccurredAt, fallback)
	if e != nil {
		return e
	}
	draft.Ref = ref
	_, e = tx.ExecContext(s.ctx, `INSERT INTO exchange(id,revision,title,body,occurred_at,context) VALUES (?,?,?,?,?,?)
			ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,title=excluded.title,body=excluded.body,
			occurred_at=excluded.occurred_at,context=excluded.context`, ref.ID, ref.Revision, draft.Title, draft.Body, draft.OccurredAt, draft.Context)
	if e != nil {
		return e
	}
	if _, e = tx.ExecContext(s.ctx, "INSERT INTO exchange_revision VALUES (?,?,?)", ref.ID, ref.Revision, draft.Body); e != nil {
		return e
	}
	if _, e = tx.ExecContext(s.ctx, "DELETE FROM exchange_participant WHERE exchange_id=?", ref.ID); e != nil {
		return e
	}
	for _, id := range draft.Participants {
		person, e := s.entity(tx, id)
		if e != nil {
			return e
		}
		if person.Kind != "person" {
			return errors.New("exchange participants must be people")
		}
		if _, e = tx.ExecContext(s.ctx, "INSERT OR IGNORE INTO exchange_participant VALUES (?,?)", ref.ID, person.Ref.ID); e != nil {
			return e
		}
	}
	*out, e = s.exchange(tx, ref.ID)
	if e != nil {
		return e
	}
	return s.refreshIndex(tx, ref)
}

const exchangeColumns = "e.id,e.revision,e.title,e.body,e.context,e.occurred_at"

func scanExchange(row scanner) (e ExchangeDraft, err error) {
	e.Ref.Kind = "exchange"
	err = row.Scan(&e.Ref.ID, &e.Ref.Revision, &e.Title, &e.Body, &e.Context, &e.OccurredAt)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return
}

func (s *Service) participants(tx *sql.Tx, id string) ([]string, error) {
	rows, err := tx.QueryContext(s.ctx, canonicalCTE+` SELECT DISTINCT c.canonical FROM exchange_participant p
		JOIN canonical c ON c.original=p.entity_id WHERE exchange_id=? ORDER BY c.canonical`, id)
	if err != nil {
		return nil, err
	}
	return collect(rows, func(row *sql.Rows) (id string, err error) { err = row.Scan(&id); return })
}

func (s *Service) exchange(tx *sql.Tx, id string) (ExchangeDraft, error) {
	e, err := scanExchange(tx.QueryRowContext(s.ctx, "SELECT "+exchangeColumns+" FROM exchange e WHERE e.deleted=0 AND e.id=?", id))
	if err != nil {
		return e, err
	}
	e.Participants, err = s.participants(tx, id)
	return e, err
}

func (s *Service) GetExchange(id string) (out ExchangeDraft, err error) {
	err = s.transaction(func(tx *sql.Tx) error { out, err = s.exchange(tx, id); return err })
	return
}

func (s *Service) exchanges(tx *sql.Tx, personID string, limit int) ([]ExchangeDraft, error) {
	id := personID
	if id != "" {
		person, err := s.entity(tx, id)
		if err != nil {
			return nil, err
		}
		id = person.Ref.ID
	}
	rows, err := tx.QueryContext(s.ctx, canonicalCTE+" SELECT "+exchangeColumns+` FROM exchange e
		WHERE e.deleted=0 AND (?='' OR EXISTS (SELECT 1 FROM exchange_participant p JOIN canonical c ON c.original=p.entity_id
		WHERE p.exchange_id=e.id AND c.canonical=?)) ORDER BY e.occurred_at DESC,e.id LIMIT ?`, id, id, limit)
	if err != nil {
		return nil, err
	}
	out, err := collect(rows, func(row *sql.Rows) (ExchangeDraft, error) { return scanExchange(row) })
	if err != nil {
		return nil, err
	}
	for i := range out {
		out[i].Participants, err = s.participants(tx, out[i].Ref.ID)
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (s *Service) ListExchanges(personID string) (out []ExchangeDraft, err error) {
	err = s.transaction(func(tx *sql.Tx) error { out, err = s.exchanges(tx, personID, -1); return err })
	return
}

type ConversationMessage struct {
	SessionID string `json:"sessionId"`
	Position  int64  `json:"position"`
	Body      string `json:"body"`
}

func (s *Service) RecordConversationMessage(message ConversationMessage) (ref Ref, err error) {
	if !required(message.SessionID, 128) || message.Position < 0 || !required(message.Body, MaxMarkdown) {
		return Ref{}, errors.New("invalid conversation message")
	}
	err = s.transaction(func(tx *sql.Tx) error {
		ref = Ref{Kind: "conversation_message", ID: rand.Text(), Revision: 1}
		if _, err := tx.ExecContext(s.ctx, `INSERT INTO conversation_message VALUES (?,?,?,?,?)
			ON CONFLICT(session_id,position) DO NOTHING`, ref.ID, message.SessionID, message.Position, message.Body, now()); err != nil {
			return err
		}
		var body string
		if err := tx.QueryRowContext(s.ctx, "SELECT id,body FROM conversation_message WHERE session_id=? AND position=?", message.SessionID, message.Position).Scan(&ref.ID, &body); err != nil {
			return err
		}
		if body != message.Body {
			return ErrConflict
		}
		return nil
	})
	return
}

type EvidenceAnchor struct {
	Source    Ref    `json:"source"`
	StartByte int    `json:"startByte"`
	EndByte   int    `json:"endByte"`
	Quote     string `json:"quote"`
	Stance    string `json:"stance"`
}

type Evidence struct {
	ID string `json:"id"`
	EvidenceAnchor
}

func (s *Service) evidenceBody(tx *sql.Tx, ref Ref) (string, error) {
	switch ref.Kind {
	case "document":
		if ref.Revision < 1 {
			return "", ErrNotFound
		}
		doc, err := s.document(tx, ref.ID, ref.Revision)
		return doc.Markdown, err
	case "exchange", "conversation_message":
		var body string
		var err error
		if ref.Kind == "exchange" {
			err = tx.QueryRowContext(s.ctx, `SELECT r.body FROM exchange e JOIN exchange_revision r ON r.exchange_id=e.id
				WHERE e.deleted=0 AND e.id=? AND r.revision=?`, ref.ID, ref.Revision).Scan(&body)
		} else if ref.Revision == 1 {
			err = tx.QueryRowContext(s.ctx, "SELECT body FROM conversation_message WHERE id=?", ref.ID).Scan(&body)
		} else {
			return "", ErrNotFound
		}
		if errors.Is(err, sql.ErrNoRows) {
			err = ErrNotFound
		}
		return body, err
	default:
		return "", errors.New("unsupported evidence source")
	}
}

func (s *Service) locateEvidence(tx *sql.Tx, a EvidenceAnchor) (int, int, error) {
	body, err := s.evidenceBody(tx, a.Source)
	if err != nil {
		return 0, 0, err
	}
	start, end := a.StartByte, a.EndByte
	if start == 0 && end == 0 && a.Quote != "" {
		start = strings.Index(body, a.Quote)
		if start < 0 || strings.Contains(body[start+len(a.Quote):], a.Quote) {
			return 0, 0, errors.New("evidence quote must identify a unique position")
		}
		end = start + len(a.Quote)
	}
	if start < 0 || end <= start || end > len(body) || !utf8.ValidString(body[start:end]) || (a.Quote != "" && body[start:end] != a.Quote) {
		return 0, 0, errors.New("evidence does not match source")
	}
	return start, end, nil
}

func (s *Service) recordEvidence(tx *sql.Tx, a EvidenceAnchor) (string, error) {
	start, end, err := s.locateEvidence(tx, a)
	if err != nil {
		return "", err
	}
	var id string
	err = tx.QueryRowContext(s.ctx, `INSERT INTO evidence VALUES (?,?,?,?,?,?,?)
		ON CONFLICT(source_kind,source_id,source_revision,start_byte,end_byte) DO UPDATE SET source_id=excluded.source_id RETURNING id`,
		rand.Text(), a.Source.Kind, a.Source.ID, a.Source.Revision, start, end, now()).Scan(&id)
	return id, err
}

func (s *Service) GetEvidence(id string) (out Evidence, err error) {
	err = s.transaction(func(tx *sql.Tx) error {
		out.ID = id
		err = tx.QueryRowContext(s.ctx, "SELECT source_kind,source_id,source_revision,start_byte,end_byte FROM evidence WHERE id=?", id).
			Scan(&out.Source.Kind, &out.Source.ID, &out.Source.Revision, &out.StartByte, &out.EndByte)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		body, err := s.evidenceBody(tx, out.Source)
		if err != nil {
			return err
		}
		out.Quote = body[out.StartByte:out.EndByte]
		return nil
	})
	return
}
