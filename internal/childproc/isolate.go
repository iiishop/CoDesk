package childproc

import (
	"context"
	"errors"
	"os"
)

type Pipes struct{ Input, Output *os.File }

// Isolated owns the pipes until both the transport and the child have stopped.
// The child only inherits its three standard handles.
func Isolated(ctx context.Context, exe string, args []string, exchange func(Pipes) error) error {
	return isolated(ctx, exe, args, exchange, launch)
}

type launcher func(context.Context, string, []string, []*os.File, func() error) error

func isolated(ctx context.Context, exe string, args []string, exchange func(Pipes) error, start launcher) (err error) {
	if err = ctx.Err(); err != nil {
		return err
	}
	in, w, e := os.Pipe()
	if e != nil {
		return e
	}
	out, r, e := os.Pipe()
	if e != nil {
		return errors.Join(e, in.Close(), w.Close())
	}
	stderr, e := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if e != nil {
		return errors.Join(e, in.Close(), w.Close(), out.Close(), r.Close())
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	child := []*os.File{in, r, stderr}
	closeChild := func() error {
		var result error
		for _, f := range child {
			result = errors.Join(result, f.Close())
		}
		child = nil
		return result
	}
	defer func() { err = errors.Join(err, closeChild()) }()
	started := false
	err = start(ctx, exe, args, child, func() error {
		started = true
		if e := closeChild(); e != nil {
			cancel()
			return errors.Join(e, w.Close(), out.Close())
		}
		e := exchange(Pipes{w, out})
		if e != nil {
			cancel()
		}
		return errors.Join(e, out.Close())
	})
	if !started {
		err = errors.Join(err, w.Close(), out.Close())
	}
	return err
}

var environment = []string{"GOMAXPROCS=1", "GOMEMLIMIT=448MiB", "GORACE=atexit_sleep_ms=0"}
