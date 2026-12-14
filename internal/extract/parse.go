package extract

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"github.com/ledongthuc/pdf"
	_ "golang.org/x/image/webp"
	"image"
	_ "image/jpeg"
	"image/png"
	"strings"
	"unicode/utf8"
)

func parse(ext string, data []byte) (r result, err error) {
	r.State = "ready"
	render := strings.HasPrefix(ext, "preview:")
	ext = strings.TrimPrefix(ext, "preview:")
	switch ext {
	case ".txt", ".md":
		if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
			return r, invalid
		}
		r.Text = strings.TrimPrefix(string(data), "\ufeff")
	case ".docx", ".pptx", ".xlsx":
		r.Text, err = office(ext, data)
	case ".png", ".jpg", ".jpeg", ".webp":
		if len(data) > 32<<20 {
			return r, invalid
		}
		want := ext[1:]
		if want == "jpg" {
			want = "jpeg"
		}
		if want == "webp" && (len(data) < 12 || int(binary.LittleEndian.Uint32(data[4:])) != len(data)-8) {
			return r, invalid
		}
		cfg, format, e := image.DecodeConfig(bytes.NewReader(data))
		if e != nil || format != want || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > 8192 || cfg.Height > 8192 || cfg.Width*cfg.Height > 16777216 {
			return r, invalid
		}
		// Validate the pixel stream only after bounding the allocation inside the worker.
		decoded, format, e := image.Decode(bytes.NewReader(data))
		if e != nil || format != want || decoded.Bounds().Dx() != cfg.Width || decoded.Bounds().Dy() != cfg.Height {
			return r, invalid
		}
		if render {
			var buf bytes.Buffer
			if e := png.Encode(&buf, decoded); e != nil {
				return r, e
			}
			if buf.Len() <= 1<<20 {
				r.Text = base64.StdEncoding.EncodeToString(buf.Bytes())
			}
		}
		r.State = "pending_vision"
	case ".pdf":
		if !bytes.HasPrefix(data, []byte("%PDF-")) || bytes.Contains(data, []byte("/Encrypt")) {
			return r, invalid
		}
		doc, e := pdf.NewReader(bytes.NewReader(data), int64(len(data)))
		if e != nil {
			return r, invalid
		}
		pages := doc.NumPage()
		if pages < 1 || pages > 4096 {
			return r, invalid
		}
		var b bytes.Buffer
		for i := 1; i <= pages; i++ {
			rows, e := doc.Page(i).GetTextByRow()
			if e != nil {
				return r, invalid
			}
			if len(rows) == 0 {
				r.State = "pending_vision"
			}
			for _, row := range rows {
				if len(row.Content) > 1 && r.State == "ready" {
					r.State = "low_confidence"
				}
				for _, t := range row.Content {
					fmt.Fprintf(&b, "[p%d x%.2f y%.2f] %s\n", i, t.X, t.Y, t.S)
					if b.Len() > maxOutput {
						return r, invalid
					}
				}
			}
		}
		r.Text = b.String()
	default:
		return r, invalid
	}
	return
}
