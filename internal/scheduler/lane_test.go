package scheduler

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestFIFOAndCancellation(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	lane := NewLane(1)
	entered, cancelled, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	first := Submit(ctx, lane, func(c context.Context) (int, error) {
		close(entered)
		<-c.Done()
		close(cancelled)
		select {
		case <-release:
		case <-ctx.Done():
		}
		return 1, nil
	})
	<-entered
	order := make(chan int, 4)
	var rest []*Handle[int]
	for i := range 4 {
		rest = append(rest, Submit(ctx, lane, func(context.Context) (int, error) { order <- i; return i, nil }))
	}
	rest[1].Cancel()
	first.Cancel()
	<-cancelled
	if _, err := rest[1].Wait(ctx); !errors.Is(err, ErrCancelled) {
		t.Fatal(err)
	}
	if s := lane.Snapshot(); s.Active != 1 || s.Queued != 3 || s.Cancelled != 1 {
		t.Fatal(s)
	}
	other := NewLane(1)
	if _, err := Submit(ctx, other, func(context.Context) (int, error) { panic("oops") }).Wait(ctx); err == nil || other.Snapshot().Failed != 1 {
		t.Fatal(err)
	}
	close(release)
	if _, err := first.Wait(ctx); !errors.Is(err, ErrCancelled) {
		t.Fatal(err)
	}
	for _, i := range []int{0, 2, 3} {
		if n, err := rest[i].Wait(ctx); err != nil || n != i || <-order != i {
			t.Fatalf("%v %v", n, err)
		}
	}
	if s := lane.Snapshot(); s != (Snapshot{PeakActive: 1, Completed: 3, Cancelled: 2}) {
		t.Fatal(s)
	}
}

func TestConcurrentLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	lane := NewLane(3)
	var active atomic.Int32
	release := make(chan struct{})
	entered := make(chan struct{}, 30)
	handles := make([]*Handle[int], 30)
	for i := range handles {
		handles[i] = Submit(ctx, lane, func(c context.Context) (int, error) {
			n := active.Add(1)
			defer active.Add(-1)
			if n > 3 {
				t.Errorf("actual concurrency %d", n)
			}
			entered <- struct{}{}
			select {
			case <-release:
			case <-c.Done():
			}
			return i, nil
		})
	}
	for range 3 {
		select {
		case <-entered:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if s := lane.Snapshot(); s.Active != 3 || s.Queued != 27 {
		t.Fatal(s)
	}
	waiter, stop := context.WithCancel(ctx)
	stop()
	if _, err := handles[0].Wait(waiter); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	close(release)
	for i, h := range handles {
		if v, err := h.Wait(ctx); v != i || err != nil {
			t.Fatal(v, err)
		}
	}
	if s := lane.Snapshot(); s != (Snapshot{Completed: 30, PeakActive: 3}) {
		t.Fatal(s)
	}
}
