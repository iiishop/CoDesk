package transfer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iiishop/CoDesk/internal/scheduler"
)

const DefaultLanes = 8
const minPart = 2 << 20

func ValidLanes(n int) bool {
	switch n {
	case 1, 2, 4, 8, 16:
		return true
	}
	return false
}

type DownloadResult struct {
	FellBack   bool
	PeakActive int
}

func Download(ctx context.Context, client *http.Client, url, dest string, progress Progress) error {
	_, err := DownloadPackage(ctx, client, url, dest, 0, 1, progress)
	return err
}

// DownloadPackage writes exclusively to a new private staging file. The caller
// must Verify before publishing it. A zero size means no manifest size is known.
func DownloadPackage(ctx context.Context, client *http.Client, url, dest string, size int64, lanes int, progress Progress) (result DownloadResult, err error) {
	if !ValidLanes(lanes) || size < 0 || size > MaxPackageBytes {
		return result, errors.New("invalid download parameters")
	}
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return result, err
	}
	defer func() {
		err = errors.Join(err, out.Close())
		if ctx.Err() != nil && !errors.Is(err, ctx.Err()) {
			err = errors.Join(ctx.Err(), err)
		}
		if err != nil {
			err = errors.Join(err, os.Remove(dest))
		}
	}()
	c := *client
	c.Transport = WithIdleTimeout(c.Transport, time.Minute)
	d := download{client: &c, out: out, progress: progress}
	if lanes > 1 && (size == 0 || size >= minPart) {
		resp, e := requestRange(ctx, &c, url, 0, 0, "")
		if e != nil {
			return result, e
		}
		if resp.StatusCode == http.StatusOK {
			result.FellBack = true
			return result, d.single(ctx, resp, size)
		}
		total, tag, err := probe(resp, size)
		if err != nil {
			return result, err
		}
		if tag != "" && total >= 2*minPart {
			count := min(lanes, int(total/minPart))
			result.PeakActive, err = d.parallel(ctx, resp.Request.URL.String(), total, tag, count)
			if err != errRange || ctx.Err() != nil {
				return result, err
			}
			// All writers have exited. Discard every old byte before restarting.
			if err = out.Truncate(0); err != nil {
				return result, err
			}
		}
		result.FellBack = true
	}
	resp, err := Fetch(ctx, &c, url)
	if err != nil {
		return result, err
	}
	return result, d.single(ctx, resp, size)
}

func requestRange(ctx context.Context, c *http.Client, url string, start, end int64, tag string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
	req.Header.Set("Accept-Encoding", "identity")
	if tag != "" {
		req.Header.Set("If-Match", tag)
	}
	return c.Do(req)
}

func strongTag(tag string) bool {
	if len(tag) < 2 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		return false
	}
	for i := 1; i < len(tag)-1; i++ {
		b := tag[i]
		if b < 0x21 || b == '"' || b == 0x7f {
			return false
		}
	}
	return true
}

func matches(resp *http.Response, start, end, total int64) bool {
	return resp.StatusCode == http.StatusPartialContent && len(resp.Header.Values("Content-Range")) == 1 &&
		resp.Header.Get("Content-Range") == fmt.Sprintf("bytes %d-%d/%d", start, end, total) &&
		(resp.ContentLength < 0 || resp.ContentLength == end-start+1) &&
		(resp.Header.Get("Content-Encoding") == "" || resp.Header.Get("Content-Encoding") == "identity")
}

// An empty tag disables parallel transfer.
func probe(resp *http.Response, size int64) (total int64, tag string, err error) {
	defer func() { err = errors.Join(err, resp.Body.Close()) }()
	n, e := strconv.ParseInt(strings.TrimPrefix(resp.Header.Get("Content-Range"), "bytes 0-0/"), 10, 64)
	etag := resp.Header.Get("ETag")
	if e != nil || n <= 0 || n > MaxPackageBytes || size != 0 && size != n || !matches(resp, 0, 0, n) || len(resp.Header.Values("ETag")) != 1 || !strongTag(etag) {
		return 0, "", nil
	}
	body, e := io.ReadAll(io.LimitReader(resp.Body, 2))
	if e != nil || len(body) != 1 {
		return 0, "", nil
	}
	return n, etag, nil
}

type download struct {
	client          *http.Client
	out             *os.File
	progress        Progress
	mu              sync.Mutex
	received, total int64
}

func (d *download) reset(total int64) {
	d.received, d.total = 0, total
	if d.progress != nil {
		d.progress(0, total)
	}
}

var errRange = errors.New("invalid download range")

func (d *download) single(ctx context.Context, resp *http.Response, size int64) error {
	if resp.ContentLength > MaxPackageBytes {
		return errors.Join(errors.New("download exceeds size limit"), resp.Body.Close())
	}
	if size == 0 {
		size = max(0, resp.ContentLength)
	}
	d.reset(size)
	return errors.Join(d.copy(ctx, resp.Body, 0, MaxPackageBytes, false), resp.Body.Close())
}

func (d *download) copy(ctx context.Context, body io.Reader, start, length int64, partial bool) error {
	buf := make([]byte, 64<<10)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := body.Read(buf)
		if int64(n) > length {
			if partial {
				return errRange
			}
			return errors.New("download exceeds size limit")
		}
		if n > 0 {
			if _, e := d.out.WriteAt(buf[:n], start); e != nil {
				return e
			}
			start += int64(n)
			length -= int64(n)
			d.advance(int64(n))
		}
		if err == io.EOF {
			if partial && length != 0 {
				return errRange
			}
			return ctx.Err()
		}
		if partial && errors.Is(err, io.ErrUnexpectedEOF) {
			return errRange
		}
		if err != nil {
			return err
		}
	}
}

func (d *download) advance(n int64) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.received += n
	if d.progress != nil {
		d.progress(d.received, d.total)
	}
}

type responseCloseError struct{ error }

func (e *responseCloseError) Unwrap() error { return e.error }

func (d *download) part(ctx context.Context, url, tag string, start, end, total int64) (err error) {
	resp, err := requestRange(ctx, d.client, url, start, end, tag)
	if err != nil {
		return err
	}
	defer func() {
		if e := resp.Body.Close(); e != nil {
			err = errors.Join(&responseCloseError{e}, err)
		}
	}()
	tags := resp.Header.Values("ETag")
	if !matches(resp, start, end, total) || len(tags) > 1 || len(tags) == 1 && tags[0] != tag {
		return errRange
	}
	return d.copy(ctx, resp.Body, start, end-start+1, true)
}

func (d *download) parallel(ctx context.Context, url string, total int64, tag string, count int) (int, error) {
	d.reset(total)
	group, cancel := context.WithCancel(ctx)
	defer cancel()
	lane := scheduler.NewLane(count)
	results := make(chan error, count)
	for i := range int64(count) {
		start, end := total*i/int64(count), total*(i+1)/int64(count)-1
		h := scheduler.Submit(group, lane, func(c context.Context) (struct{}, error) {
			return struct{}{}, d.part(c, url, tag, start, end, total)
		})
		go func() {
			_, err := h.Wait(context.Background())
			results <- err
		}()
	}
	// Only a clean protocol mismatch permits retry. A concurrent disk or
	// response close failure must survive cancellation of the other parts.
	var failure error
	retry := false
	for range count {
		err := <-results
		if err == nil {
			continue
		}
		alreadyCancelled := group.Err() != nil
		cancel()
		if err == errRange {
			retry = true
			continue
		}
		var closeErr *responseCloseError
		var diskErr *os.PathError
		if !alreadyCancelled || !errors.Is(err, context.Canceled) || errors.As(err, &closeErr) || errors.As(err, &diskErr) {
			failure = errors.Join(failure, err)
		}
	}
	if failure == nil {
		if ctx.Err() != nil {
			failure = ctx.Err()
		} else if retry {
			failure = errRange
		}
	}
	return lane.Snapshot().PeakActive, failure
}
