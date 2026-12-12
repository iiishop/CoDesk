package canvas

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"image"
	"image/draw"
	"image/png"
	"math"
	"path/filepath"
)

// Read only IFD0 orientation, never copy profiles, comments or other metadata.
func orientation(data []byte) (int, error) {
	var t []byte
	if bytes.HasPrefix(data, []byte{255, 216}) {
		for b := data[2:]; len(b) >= 4 && b[0] == 255 && b[1] != 218; {
			if b[1] == 255 {
				b = b[1:]
				continue
			}
			n := int(binary.BigEndian.Uint16(b[2:])) + 2
			if n < 4 || n > len(b) {
				return 0, invalid
			}
			if b[1] == 225 && bytes.HasPrefix(b[4:n], []byte("Exif\x00\x00")) {
				t = b[10:n]
				break
			}
			b = b[n:]
		}
	} else if len(data) > 8 {
		for b := data[8:]; len(b) >= 12; {
			n := int(binary.BigEndian.Uint32(b))
			if n > len(b)-12 {
				return 0, invalid
			}
			if string(b[4:8]) == "eXIf" {
				t = b[8 : n+8]
				break
			}
			b = b[n+12:]
		}
	}
	if t == nil {
		return 1, nil
	}
	if len(t) < 8 {
		return 0, invalid
	}
	var order binary.ByteOrder
	switch string(t[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 0, invalid
	}
	offset := int(order.Uint32(t[4:]))
	if order.Uint16(t[2:]) != 42 || offset > len(t)-2 {
		return 0, invalid
	}
	n := int(order.Uint16(t[offset:]))
	t = t[offset+2:]
	for range n {
		if len(t) < 12 {
			return 0, invalid
		}
		if order.Uint16(t) == 274 {
			v := int(order.Uint16(t[8:]))
			if order.Uint16(t[2:]) != 3 || order.Uint32(t[4:]) != 1 || v < 1 || v > 8 {
				return 0, invalid
			}
			return v, nil
		}
		t = t[12:]
	}
	return 1, nil
}
func originalPixel(x, y, w, h, dir int) (int, int) {
	if dir >= 5 {
		x, y = y, x
	}
	if dir == 2 || dir == 3 || dir == 7 || dir == 8 {
		x = w - 1 - x
	}
	if dir == 3 || dir == 4 || dir == 6 || dir == 7 {
		y = h - 1 - y
	}
	return x, y
}
func (s *Service) crop(hash string, v *Preview, masks []Box) error {
	if !hashKey.MatchString(hash) || len(masks) > 128 {
		return invalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := readFile(filepath.Join(s.root, hash))
	if err != nil {
		return err
	}
	if digest(raw) != hash {
		return missing
	}
	dir, err := orientation(raw)
	if err != nil {
		return err
	}
	src, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return err
	}
	w, h := src.Bounds().Dx(), src.Bounds().Dy()
	frame := Box{0, 0, float64(w), float64(h)}
	if dir >= 5 {
		frame.W, frame.H = frame.H, frame.W
	}
	pixels := func(b Box) image.Rectangle {
		p := project(frame, b)
		return image.Rect(int(math.Floor(p.X)), int(math.Floor(p.Y)), int(math.Ceil(p.X+p.W)), int(math.Ceil(p.Y+p.H))).Intersect(image.Rect(0, 0, int(frame.W), int(frame.H)))
	}
	rect := pixels(v.Crop)
	if rect.Empty() {
		return invalid
	}
	dst := image.NewRGBA(rect)
	for y := rect.Min.Y; y < rect.Max.Y; y++ {
		for x := rect.Min.X; x < rect.Max.X; x++ {
			dst.Set(x, y, src.At(originalPixel(x, y, w, h, dir)))
		}
	}
	for _, m := range masks {
		draw.Draw(dst, pixels(m), image.Black, image.Point{}, draw.Src)
	}
	var buf bytes.Buffer
	if err = png.Encode(&buf, dst); err != nil {
		return err
	}
	if buf.Len() > 1<<20 {
		return errors.New("裁片超过 1 MiB，请缩小圈选范围")
	}
	v.Crop = normalized(frame, Box{float64(rect.Min.X), float64(rect.Min.Y), float64(rect.Dx()), float64(rect.Dy())})
	v.PNG = "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
	return nil
}
