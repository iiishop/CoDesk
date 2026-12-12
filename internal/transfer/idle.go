package transfer

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"
)

var ErrIdle = errors.New("download timed out without progress")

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
	timer := time.AfterFunc(tr.idle, func() { cancel(ErrIdle) })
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
	if errors.Is(context.Cause(b.ctx), ErrIdle) {
		return n, ErrIdle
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

func WithIdleTimeout(base http.RoundTripper, idle time.Duration) http.RoundTripper {
	if base == nil {
		base = http.DefaultTransport
	}
	if _, ok := base.(idleTransport); ok {
		return base
	}
	return idleTransport{base, idle}
}
