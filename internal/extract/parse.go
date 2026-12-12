package extract

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"github.com/ledongthuc/pdf"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"strings"
	"unicode/utf8"
)

func parse(ext string, data []byte) (r result, err error) {
	r.State = "ready"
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
		var w, h int
		if ext == ".webp" {
			w, h = webp(data)
		} else {
			c, format, e := image.DecodeConfig(bytes.NewReader(data))
			if e != nil || format == "png" != (ext == ".png") {
				return r, invalid
			}
			w, h = c.Width, c.Height
		}
		if w < 1 || h < 1 || w > 8192 || h > 8192 || w*h > 16777216 {
			return r, invalid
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
func webp(b []byte) (int, int) {
	if len(b) < 30 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WEBP" || int(binary.LittleEndian.Uint32(b[4:])) != len(b)-8 {
		return 0, 0
	}
	switch string(b[12:16]) {
	case "VP8X":
		return 1 + int(b[24]) + int(b[25])<<8 + int(b[26])<<16, 1 + int(b[27]) + int(b[28])<<8 + int(b[29])<<16
	case "VP8 ":
		if string(b[23:26]) == "\x9d\x01\x2a" {
			return int(binary.LittleEndian.Uint16(b[26:]) & 16383), int(binary.LittleEndian.Uint16(b[28:]) & 16383)
		}
	case "VP8L":
		if b[20] == 47 {
			v := binary.LittleEndian.Uint32(b[21:])
			return int(v&16383) + 1, int((v>>14)&16383) + 1
		}
	}
	return 0, 0
}
