package drain

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestManager_ImmediateDrainWhenIdle(t *testing.T) {
	var drainedCalls atomic.Int32
	mgr := NewManager(Options{
		OnDrained: func() {
			drainedCalls.Add(1)
		},
	})
	defer mgr.Close()

	if !mgr.CanAcceptNewWork() || mgr.State() != StateActive {
		t.Fatalf("expected initial ACTIVE & CanAcceptNewWork=true, got state=%s", mgr.State())
	}

	// PAUSED blocks new work without firing onDrained.
	mgr.SetDesiredState(StatePaused)
	if mgr.CanAcceptNewWork() || mgr.State() != StatePaused {
		t.Fatalf("expected PAUSED & CanAcceptNewWork=false, got %s", mgr.State())
	}
	if drainedCalls.Load() != 0 {
		t.Fatalf("unexpected onDrained during PAUSED")
	}

	// Idle DRAINING transitions immediately to DRAINED and fires callback once.
	mgr.SetDesiredState(StateDraining)
	if mgr.State() != StateDrained || mgr.CanAcceptNewWork() {
		t.Fatalf("expected immediate DRAINED, got %s", mgr.State())
	}
	if drainedCalls.Load() != 1 {
		t.Fatalf("onDrained calls = %d, want 1", drainedCalls.Load())
	}

	// Duplicate SetDesiredState(DRAINING) in the same cycle must NOT fire onDrained again.
	mgr.SetDesiredState(StateDraining)
	if drainedCalls.Load() != 1 {
		t.Fatalf("duplicate DRAINING fired onDrained again: %d", drainedCalls.Load())
	}
}

func TestManager_DrainsAfterUploadsDownloadsAndQueueFinish(t *testing.T) {
	var queueDepth atomic.Int32
	queueDepth.Store(2)

	var drainedCalls atomic.Int32
	drainedCh := make(chan State, 2)

	var mgr *Manager
	mgr = NewManager(Options{
		PollInterval: 15 * time.Millisecond,
		QueueDepthFunc: func() int {
			return int(queueDepth.Load())
		},
		OnDrained: func() {
			drainedCalls.Add(1)
			// Calling mgr.State() inside onDrained must not deadlock!
			drainedCh <- mgr.State()
		},
	})
	defer mgr.Close()

	mgr.BeginUpload()
	mgr.BeginDownload()

	mgr.SetDesiredState(StateDraining)
	if mgr.State() != StateDraining {
		t.Fatalf("expected DRAINING while work in flight, got %s", mgr.State())
	}
	if mgr.CanAcceptNewWork() {
		t.Fatal("CanAcceptNewWork must be false while DRAINING")
	}

	// Finish HTTP upload -> still has 1 download + 2 queue items.
	mgr.EndUpload()
	if mgr.State() != StateDraining {
		t.Fatalf("expected still DRAINING after upload ended, got %s", mgr.State())
	}

	// Finish HTTP download -> still has 2 background queue items!
	mgr.EndDownload()
	if mgr.State() != StateDraining {
		t.Fatalf("expected still DRAINING while queueDepth=2, got %s", mgr.State())
	}

	// Background queue drops to 0 asynchronously -> background watcher transitions DRAINING -> DRAINED!
	queueDepth.Store(0)

	select {
	case st := <-drainedCh:
		if st != StateDrained {
			t.Fatalf("onDrained observed state %s, want DRAINED", st)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for automatic DRAINING -> DRAINED transition")
	}

	if drainedCalls.Load() != 1 {
		t.Fatalf("onDrained calls = %d, want 1", drainedCalls.Load())
	}

	// Re-activating to ACTIVE and starting a second drain cycle must fire onDrained a second time!
	mgr.SetDesiredState(StateActive)
	if !mgr.CanAcceptNewWork() || mgr.State() != StateActive {
		t.Fatalf("expected ACTIVE after resume, got %s", mgr.State())
	}

	mgr.BeginUpload()
	mgr.SetDesiredState(StateDraining)
	if mgr.State() != StateDraining {
		t.Fatalf("expected DRAINING on second cycle, got %s", mgr.State())
	}
	mgr.EndUpload()

	if mgr.State() != StateDrained || drainedCalls.Load() != 2 {
		t.Fatalf("second drain cycle: state=%s calls=%d, want DRAINED and 2", mgr.State(), drainedCalls.Load())
	}
}

func TestManager_ConcurrencySafety(t *testing.T) {
	var q atomic.Int32
	mgr := NewManager(Options{
		PollInterval:   10 * time.Millisecond,
		QueueDepthFunc: func() int { return int(q.Load()) },
	})
	defer mgr.Close()

	var wg sync.WaitGroup
	for g := 0; g < 12; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				mgr.BeginUpload()
				mgr.BeginDownload()
				_ = mgr.Snapshot()
				_ = mgr.CanAcceptNewWork()
				if id == 0 && i%25 == 0 {
					mgr.SetDesiredState(StateDraining)
				} else if id == 1 && i%30 == 0 {
					mgr.SetDesiredState(StateActive)
				}
				mgr.EndDownload()
				mgr.EndUpload()
			}
		}(g)
	}
	wg.Wait()
}
