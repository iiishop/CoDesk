package noderuntime

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"
)

var errIdle = errors.New("Node download timed out without progress")

// Keep the updater's network policy separate. Apply the inactivity limit
// to both the checksum list and the archive, including unknown lengths.
func DownloadClient() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.ResponseHeaderTimeout = 30 * time.Second
	return &http.Client{Timeout: 15 * time.Minute, Transport: idleTransport{tr, time.Minute}}
}

type idleTransport struct {
	base http.RoundTripper
	idle time.Duration
}

func (tr idleTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithCancelCause(req.Context())
	resp, err := tr.base.RoundTrip(req.WithContext(ctx))
	if err != nil {
		cancel(nil)
		return nil, err
	}
	timer := time.AfterFunc(tr.idle, func() { cancel(errIdle) })
	resp.Body = &idleBody{resp.Body, ctx, cancel, timer, tr.idle}
	return resp, nil
}

type idleBody struct {
	io.ReadCloser
	ctx    context.Context
	cancel context.CancelCauseFunc
	timer  *time.Timer
	idle   time.Duration
}

func (b *idleBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if errors.Is(context.Cause(b.ctx), errIdle) {
		return n, errIdle
	}
	if err != nil {
		b.timer.Stop()
	} else if n > 0 {
		b.timer.Reset(b.idle)
	}
	return n, err
}
func (b *idleBody) Close() error {
	b.timer.Stop()
	defer b.cancel(nil)
	return b.ReadCloser.Close()
}
