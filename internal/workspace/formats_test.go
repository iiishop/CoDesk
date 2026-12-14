package workspace

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"encoding/base64"
	"fmt"
	"github.com/iiishop/CoDesk/internal/pi"
	"io"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func office(t *testing.T, name, body string) []byte {
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	f, e := w.Create(name)
	must(t, e)
	_, e = f.Write([]byte(body))
	must(t, e)
	must(t, w.Close())
	return b.Bytes()
}
func TestOffice(t *testing.T) {
	for _, tc := range []struct{ ext, name, xml, want string }{
		{".docx", "word/document.xml", "<document><tbl><tr><tc><t>研发</t></tc><tc/><tc><t>三万元</t></tc></tr></tbl></document>", "研发\t\t三万元"},
		{".pptx", "ppt/slides/slide1.xml", "<sld><tbl><tr><tc><t>研发</t></tc><tc/><tc><t>三万元</t></tc></tr></tbl></sld>", "研发\t\t三万元"},
		{".xlsx", "xl/worksheets/sheet1.xml", `<worksheet><row><c r="A2"><v>研发</v></c><c r="C2"><v>三万元</v></c></row><mergeCells><mergeCell ref="A3:C3"/></mergeCells></worksheet>`, "A2=研发\t\tC2=三万元"},
	} {
		t.Run(tc.ext, func(t *testing.T) {
			text, status, e := extract(t.Context(), tc.ext, office(t, tc.name, tc.xml))
			must(t, e)
			if status != "ready" || !strings.Contains(text, tc.want) || tc.ext == ".xlsx" && !strings.Contains(text, "A3:C3") {
				t.Fatal(status, text)
			}
		})
	}
	for _, b := range [][]byte{[]byte("bad"), office(t, "word/document.xml", "<!DOCTYPE d><document/>"), office(t, "../word/document.xml", "<document/>"), office(t, "word/document.xml", strings.Repeat("a", 1000000))} {
		if _, _, e := extract(t.Context(), ".docx", b); e == nil {
			t.Fatal("bad input")
		}
	}
}

func pdfFixture(text string) []byte {
	var b bytes.Buffer
	b.WriteString("%PDF-1.4\n")
	stream := "BT /F1 12 Tf 50 100 Td (" + text + ") Tj ET"
	objects := []string{"<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 1 /Kids [3 0 R] >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream), stream)}
	var offsets []int
	for i, v := range objects {
		offsets = append(offsets, b.Len())
		fmt.Fprintf(&b, "%d 0 obj\n%s\nendobj\n", i+1, v)
	}
	xref := b.Len()
	b.WriteString("xref\n0 6\n0000000000 65535 f \n")
	for _, off := range offsets {
		fmt.Fprintf(&b, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&b, "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", xref)
	return b.Bytes()
}
func TestPageRows(t *testing.T) {
	text, _, e := extract(t.Context(), ".pdf", pdfFixture("Budget"))
	must(t, e)
	if !strings.Contains(text, "Budget") || !strings.Contains(text, "[p1 x") {
		t.Fatal(text)
	}
}
func TestImageApproval(t *testing.T) {
	s := testWorkspace(t)
	data, e := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
	must(t, e)
	r, e := s.Archive(ImportFile{Name: "example.png", Operation: "img", Folder: "root", Data: data})
	must(t, e)
	if r.State != "pending_vision" {
		t.Fatal(r)
	}
	node, e := exec.LookPath("node")
	must(t, e)
	script, e := filepath.Abs("../../sidecar/host.mjs")
	must(t, e)
	bridge, e := pi.Start(t.Context(), node, script, t.TempDir())
	must(t, e)
	defer bridge.Close()
	a, e := NewAgent(s, t.TempDir(), func() *pi.Bridge { return bridge })
	must(t, e)
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		payload, err := io.ReadAll(req.Body)
		if err != nil || !bytes.Contains(payload, []byte("data:image/png;base64,")) || bytes.Contains(payload, []byte("临时.png")) {
			t.Error("invalid image input")
		}
		calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `data: {"id":"a","choices":[{"index":0,"delta":{"role":"assistant","content":"入职清单"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n")
	}))
	defer api.Close()
	on := true
	_, e = a.SetModelConfig(ModelSettings{Provider: "openai-compatible", BaseURL: api.URL, Model: "deepseek-flash", APIKey: "test-key", SupportsVision: &on})
	must(t, e)
	h, e := a.GetChatHistory()
	must(t, e)
	input, e := a.PrepareChatInput(ChatInputRequest{SessionID: h.SessionID, Task: "img", Name: "临时.png", Data: base64.StdEncoding.EncodeToString(data)})
	must(t, e)
	if input.State != "pending_vision" || input.ID == "" {
		t.Fatal(input)
	}
	q := ImageConsent{Ref: r.Ref, Hash: r.Hash, Model: "deepseek-flash", BaseURL: api.URL}
	if _, e = a.DescribeImage(q); e == nil || calls.Load() != 0 {
		t.Fatal("unconfirmed")
	}
	q.Confirmed = true
	if _, e = a.DescribeImage(q); e == nil || calls.Load() != 0 {
		t.Fatal("no processing grant")
	}
	grant := func() {
		c, err := a.AccessCatalog()
		must(t, err)
		c.Draft.Bindings = nil
		for _, i := range c.Items {
			if i.Ref.ID == q.Ref.ID && (i.Ref.Kind == "document") {
				c.Draft.Bindings = append(c.Draft.Bindings, AccessBinding{Ref: i.Ref, AI: "models", Models: []string{c.Channel}})
			}
		}
		v, err := a.PreviewAccess(c.Draft)
		must(t, err)
		must(t, a.ConfirmAccess(v.Token))
	}
	grant()
	// Reproduce a legacy, header-only PNG accepted by the previous parser.
	root, e := s.objectRoot()
	must(t, e)
	truncated, e := publish(root, bytes.NewReader(data[:33]))
	must(t, e)
	_, e = s.db.Exec("INSERT INTO blob VALUES(?,33,'.png','ready',NULL)", truncated)
	must(t, e)
	_, e = s.db.Exec("UPDATE revision SET parser_rev='.png:1',hash=? WHERE doc=?", truncated, r.Ref.ID)
	must(t, e)
	q.Hash = truncated
	grant()
	if _, e = a.DescribeImage(q); e == nil || calls.Load() != 0 {
		t.Fatal("sent malformed image")
	}
	_, e = s.db.Exec("UPDATE revision SET hash=? WHERE doc=?", r.Hash, r.Ref.ID)
	must(t, e)
	q.Hash = r.Hash
	grant()
	// A normal pending PNG has no text. Seed a legacy placeholder as
	// the last gap, with a cached vector for the actual vision result.
	must(t, s.transaction(func(tx *sql.Tx) error {
		if err := indexChunks(tx, Document{DocumentDraft: DocumentDraft{Ref: r.Ref, Title: "example.png", Markdown: "占位"}}); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO settings VALUES('embedding.building','vision-space')"); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO embedding VALUES('vision-space',?,?)", sum([]byte("模型识图结果（待核实）\n入职清单")), []byte{0, 0, 128, 63}); err != nil {
			return err
		}
		_, err := tx.Exec("INSERT OR IGNORE INTO index_job VALUES(?,1,?,'vision-space','embed')", r.Ref.ID, sum([]byte("占位")))
		return err
	}))
	ref, e := a.DescribeImage(q)
	must(t, e)
	if ref.Revision != 2 || calls.Load() != 1 {
		t.Fatal(ref)
	}
	var promoted bool
	must(t, s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM settings WHERE key='embedding.active' AND value='vision-space')
 AND NOT EXISTS(SELECT 1 FROM settings WHERE key='embedding.building')
 AND NOT EXISTS(SELECT 1 FROM index_job WHERE action='embed')
 AND EXISTS(SELECT 1 FROM current_chunk c JOIN embedding e ON e.input_hash=c.quote_hash WHERE e.space_id='vision-space' AND c.rev=2)`).Scan(&promoted))
	if !promoted {
		t.Error("vision revision did not activate covered space")
	}
	hits, e := s.Recall("入职")
	must(t, e)
	if len(hits) != 1 {
		t.Fatal(hits)
	}
	cat, e := a.AccessCatalog()
	must(t, e)
	consent := ChatVisionConsent{SessionID: h.SessionID, ID: input.ID, Channel: cat.Channel, Version: cat.Draft.Version}
	if _, e = a.DescribeChatInput(consent); e == nil || calls.Load() != 1 {
		t.Fatal("unconfirmed vision")
	}
	turn := ChatRequest{SessionID: h.SessionID, Inputs: []string{input.ID}}
	if _, e = a.inputContext(turn); e == nil {
		t.Fatal("pending sent")
	}
	consent.Confirmed = true
	consent.Version = "stale"
	if _, e = a.DescribeChatInput(consent); e == nil || calls.Load() != 1 {
		t.Fatal("stale vision")
	}
	consent.Version = cat.Draft.Version
	ready, e := a.DescribeChatInput(consent)
	must(t, e)
	if ready.ID != input.ID || ready.State != "ready" || !strings.Contains(ready.Text, "入职清单") || calls.Load() != 2 {
		t.Fatal(ready)
	}
	if _, e = a.DescribeChatInput(consent); e == nil || calls.Load() != 2 {
		t.Fatal("replayed vision")
	}
	parts, e := a.inputContext(turn)
	must(t, e)
	if len(parts) != 1 || parts[0].Text != ready.Text {
		t.Fatal(parts)
	}
	if _, e = a.ArchiveChatInput(h.SessionID, input.ID, "root", false); e == nil {
		t.Fatal("unconfirmed archive")
	}
	var n int
	must(t, s.db.QueryRow("SELECT count(*) FROM archive_receipt").Scan(&n))
	if n != 1 {
		t.Fatal("implicit archive", n)
	}
	stored, e := a.ArchiveChatInput(h.SessionID, input.ID, "root", true)
	must(t, e)
	retry, e := a.ArchiveChatInput(h.SessionID, input.ID, "root", true)
	must(t, e)
	if stored.Ref != retry.Ref || stored.Hash != sum(data) || stored.State != "pending_vision" {
		t.Fatal(stored, retry)
	}
	must(t, s.db.QueryRow("SELECT count(*) FROM archive_receipt").Scan(&n))
	if n != 2 {
		t.Fatal("duplicate archive", n)
	}
	must(t, a.DiscardChatInput(input.ID))
	if _, e = a.inputContext(turn); e == nil {
		t.Fatal("removed OCR")
	}

}
