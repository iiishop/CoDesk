package extract

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var slide = regexp.MustCompile(`^ppt/slides/slide([1-9][0-9]*)\.xml$`)
var sheet = regexp.MustCompile(`^xl/worksheets/sheet([1-9][0-9]*)\.xml$`)
var coord = regexp.MustCompile(`^([A-Z]{1,3})[1-9][0-9]{0,6}$`)

func office(ext string, data []byte) (string, error) {
	z, e := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if e != nil || len(z.File) > 4096 {
		return "", invalid
	}
	entries := map[string]*zip.File{}
	var size uint64
	for _, f := range z.File {
		name := strings.ToLower(f.Name)
		if name == "" || entries[name] != nil || strings.ContainsAny(name, "\\:\x00") || strings.HasPrefix(name, "/") || strings.HasPrefix(name, "../") || strings.TrimSuffix(name, "/") != path.Clean(name) || name == ".." || f.Flags&1 != 0 || (!f.Mode().IsRegular() && !f.FileInfo().IsDir()) || f.UncompressedSize64 > 32<<20 || f.UncompressedSize64 > 100*f.CompressedSize64 {
			return "", invalid
		}
		if strings.Contains(name, "vbaproject") || strings.Contains(name, "/embeddings/") || strings.HasSuffix(name, ".zip") || strings.Contains(name, "externallinks") {
			return "", invalid
		}
		entries[name] = f
		size += f.UncompressedSize64
		if size > 256<<20 {
			return "", invalid
		}
	}
	var out bytes.Buffer
	var shared []string
	var parts []string
	for name, f := range entries {
		if f.FileInfo().IsDir() {
			continue
		}
		if name == "word/document.xml" && ext == ".docx" || slide.MatchString(name) && ext == ".pptx" || sheet.MatchString(name) && ext == ".xlsx" {
			parts = append(parts, name)
			continue
		}
		if e = readPart(f, "validate", &out, &shared); e != nil {
			return "", e
		}
	}
	sort.Slice(parts, func(i, j int) bool {
		if len(parts[i]) != len(parts[j]) {
			return len(parts[i]) < len(parts[j])
		}
		return parts[i] < parts[j]
	})
	if len(parts) == 0 {
		return "", invalid
	}
	for _, name := range parts {
		fmt.Fprintf(&out, "[%s]\n", name)
		if e = readPart(entries[name], ext, &out, &shared); e != nil {
			return "", e
		}
	}
	return out.String(), nil
}
func attr(s xml.StartElement, key string) string {
	for _, a := range s.Attr {
		if a.Name.Local == key {
			return a.Value
		}
	}
	return ""
}
func readPart(f *zip.File, mode string, out *bytes.Buffer, shared *[]string) (err error) {
	r, e := f.Open()
	if e != nil {
		return e
	}
	defer func() { err = errors.Join(err, r.Close()) }()
	raw, e := io.ReadAll(io.LimitReader(r, (32<<20)+1))
	if e != nil || uint64(len(raw)) != f.UncompressedSize64 || bytes.HasPrefix(raw, []byte("PK\x03\x04")) {
		return invalid
	}
	if !strings.HasSuffix(f.Name, ".xml") && !strings.HasSuffix(f.Name, ".rels") {
		return nil
	}
	if bytes.Contains(bytes.ToLower(raw), []byte("macroenabled")) {
		return invalid
	}
	d := xml.NewDecoder(bytes.NewReader(raw))
	depth, roots, col := 0, 0, 0
	var text, inCell, si bool
	var value bytes.Buffer
	var cell, typ string
	for {
		token, e := d.Token()
		if e == io.EOF {
			break
		}
		if e != nil {
			return invalid
		}
		switch v := token.(type) {
		case xml.Directive:
			return invalid
		case xml.StartElement:
			depth++
			if depth == 1 {
				roots++
			}
			if depth > 64 {
				return invalid
			}
			name := v.Name.Local
			if name == "Relationship" {
				target := attr(v, "Target")
				if strings.EqualFold(attr(v, "TargetMode"), "external") || strings.ContainsAny(target, ":\\") || strings.HasPrefix(target, "//") {
					return invalid
				}
			}
			if mode == "validate" && f.Name != "xl/sharedStrings.xml" {
				continue
			}
			switch name {
			case "si":
				si = true
				value.Reset()
			case "tr", "row":
				col = 0
			case "tc":
				if col > 0 {
					out.WriteByte('\t')
				}
				col++
				inCell = true
			case "c":
				cell = attr(v, "r")
				typ = attr(v, "t")
				m := coord.FindStringSubmatch(cell)
				if m == nil {
					return invalid
				}
				n := 0
				for _, c := range m[1] {
					n = n*26 + int(c-'A'+1)
				}
				if n <= col || n > 16384 {
					return invalid
				}
				for j := max(1, col); j < n; j++ {
					out.WriteByte('\t')
				}
				col = n
				inCell = true
				value.Reset()
			case "mergeCell":
				fmt.Fprintf(out, "[merge %s]\n", attr(v, "ref"))
			case "t", "v":
				text = true
			}
		case xml.CharData:
			if text {
				if si || cell != "" {
					value.Write(v)
				} else if mode != "validate" {
					out.Write(v)
				}
			}
		case xml.EndElement:
			depth--
			if mode == "validate" && f.Name != "xl/sharedStrings.xml" {
				continue
			}
			switch v.Name.Local {
			case "si":
				si = false
				*shared = append(*shared, value.String())
				if len(*shared) > 500000 {
					return invalid
				}
			case "t", "v":
				text = false
			case "p":
				if !inCell {
					out.WriteByte('\n')
				}
			case "tc":
				inCell = false
			case "tr", "row":
				out.WriteByte('\n')
			case "c":
				val := value.String()
				if typ == "s" {
					i, e := strconv.Atoi(val)
					if e != nil || i < 0 || i >= len(*shared) {
						return invalid
					}
					val = (*shared)[i]
				}
				if val != "" {
					fmt.Fprintf(out, "%s=%s", cell, val)
				}
				cell = ""
				inCell = false
			}
		}
		if out.Len() > maxOutput {
			return invalid
		}
	}
	if depth != 0 || roots != 1 {
		return invalid
	}
	return nil
}
