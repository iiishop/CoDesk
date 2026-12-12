// Package scheduler runs FIFO queues with independent concurrency limits.
package scheduler

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"sync"
)

var ErrCancelled = context.Canceled

type Snapshot struct {
	Active, PeakActive, Queued   int
	Completed, Failed, Cancelled int
}

// A Lane is an independent scheduler. Share one Lane for a global limit.
type Lane struct {
	mu    sync.Mutex
	limit int
	queue list.List
	stats Snapshot
}

func NewLane(limit int) *Lane {
	if limit < 1 {
		panic("scheduler: concurrency must be positive")
	}
	return &Lane{limit: limit}
}

func (l *Lane) Snapshot() Snapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.stats
	s.Queued = l.queue.Len()
	return s
}

type job struct {
	lane   *Lane
	ctx    context.Context
	cancel context.CancelFunc
	stop   func() bool
	queued *list.Element
	run    func() error
	done   chan struct{}
	err    error
}

type Handle[T any] struct {
	task  *job
	value T
}

func Submit[T any](parent context.Context, l *Lane, fn func(context.Context) (T, error)) *Handle[T] {
	ctx, cancel := context.WithCancel(parent)
	j := &job{lane: l, ctx: ctx, cancel: cancel, done: make(chan struct{})}
	h := &Handle[T]{task: j}
	j.run = func() error {
		v, err := fn(ctx)
		h.value = v
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	j.queued = l.queue.PushBack(j)
	j.stop = context.AfterFunc(parent, h.Cancel)
	l.dispatch()
	return h
}

// Wait only bounds the wait. Cancel the handle to stop the work itself.
func (h *Handle[T]) Wait(ctx context.Context) (T, error) {
	select {
	case <-h.task.done:
		return h.value, h.task.err
	case <-ctx.Done():
		var zero T
		return zero, ctx.Err()
	}
}

func (h *Handle[T]) Cancel() {
	j := h.task
	l := j.lane
	l.mu.Lock()
	defer l.mu.Unlock()
	j.cancel()
	if j.queued != nil {
		l.queue.Remove(j.queued)
		j.queued = nil
		j.finish(nil)
	}
}

// All queue transitions, including completion, hold the lane lock.
func (l *Lane) dispatch() {
	for l.stats.Active < l.limit && l.queue.Len() > 0 {
		j := l.queue.Remove(l.queue.Front()).(*job)
		j.queued = nil
		if j.ctx.Err() != nil {
			j.finish(nil)
			continue
		}
		l.stats.Active++
		l.stats.PeakActive = max(l.stats.PeakActive, l.stats.Active)
		go j.execute()
	}
}

func (j *job) execute() {
	var err error
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("scheduler task panic: %v", p)
		}
		l := j.lane
		l.mu.Lock()
		defer l.mu.Unlock()
		l.stats.Active--
		j.finish(err)
		l.dispatch()
	}()
	if j.ctx.Err() == nil {
		err = j.run()
	}
}

func (j *job) finish(err error) {
	j.stop()
	switch {
	case j.ctx.Err() != nil:
		j.lane.stats.Cancelled++
		if err == nil {
			err = j.ctx.Err()
		} else if !errors.Is(err, j.ctx.Err()) {
			err = errors.Join(j.ctx.Err(), err)
		}
	case err != nil:
		j.lane.stats.Failed++
	default:
		j.lane.stats.Completed++
	}
	j.err = err
	j.run = nil
	j.cancel()
	close(j.done)
}
