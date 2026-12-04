// Package drain manages the operational lifecycle state of a Transfer Node
// (ACTIVE, PAUSED, DRAINING, DRAINED) and coordinates safe drain completion
// across active HTTP uploads, HTTP downloads, and background queues.
package drain

import (
	"io"
	"log/slog"
	"sync"
	"time"
)

// State represents the operational state of the Transfer Node.
type State string

const (
	StateActive   State = "ACTIVE"
	StatePaused   State = "PAUSED"
	StateDraining State = "DRAINING"
	StateDrained  State = "DRAINED"
)

// QueueDepthFunc returns the total number of pending + active background jobs
// (e.g. upload worker pool pending/delayed/active chunks + active ZIP builds).
type QueueDepthFunc func() int

// Snapshot captures a consistent point-in-time view of the node's drain metrics.
type Snapshot struct {
	State           State
	DesiredState    State
	ActiveUploads   int
	ActiveDownloads int
	QueueDepth      int
}

// Options configures optional hooks and poll cadence for Manager.
type Options struct {
	InitialState   State
	QueueDepthFunc QueueDepthFunc
	OnDrained      func()
	PollInterval   time.Duration
	Logger         *slog.Logger
}

// Manager tracks in-flight HTTP transfers and background queue depth, transitioning
// DRAINING -> DRAINED automatically as soon as all work reaches zero.
type Manager struct {
	mu              sync.Mutex
	state           State
	desiredState    State
	activeUploads   int
	activeDownloads int
	queueDepthFn    QueueDepthFunc
	onDrained       func()
	pollInterval    time.Duration
	logger          *slog.Logger

	// drainCycle increments every time the node enters a new DRAINING cycle from
	// a non-draining desired state; notifiedCycle ensures onDrained fires at most once per cycle.
	drainCycle    uint64
	notifiedCycle uint64

	watcherStop chan struct{}
	closed      bool
}

// NewManager creates a Manager starting in ACTIVE (or opts.InitialState).
func NewManager(opts Options) *Manager {
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	poll := opts.PollInterval
	if poll <= 0 {
		poll = 100 * time.Millisecond
	}
	initState := normalizeDesiredState(opts.InitialState)

	m := &Manager{
		state:        initState,
		desiredState: initState,
		queueDepthFn: opts.QueueDepthFunc,
		onDrained:    opts.OnDrained,
		pollInterval: poll,
		logger:       logger,
	}
	if initState == StateDraining {
		m.drainCycle = 1
		cb := m.evaluateLocked()
		if cb != nil {
			cb()
		} else {
			m.startWatcherLocked()
		}
	}
	return m
}

// CanAcceptNewWork reports whether the node accepts brand-new non-sticky work.
// True strictly when operational state is ACTIVE.
func (m *Manager) CanAcceptNewWork() bool {
	m.mu.Lock()
	ok := m.state == StateActive
	m.mu.Unlock()
	return ok
}

// State returns the current operational state (ACTIVE, PAUSED, DRAINING, or DRAINED).
func (m *Manager) State() State {
	m.mu.Lock()
	st := m.state
	m.mu.Unlock()
	return st
}

// DesiredState returns the desired administrative state (ACTIVE, PAUSED, or DRAINING).
func (m *Manager) DesiredState() State {
	m.mu.Lock()
	st := m.desiredState
	m.mu.Unlock()
	return st
}

// SetDesiredState updates the node's target operational state (pushed from Core via
// ConfigSnapshot or SetDrainMode command).
func (m *Manager) SetDesiredState(desired State) {
	target := normalizeDesiredState(desired)

	var cb func()
	m.mu.Lock()
	prevState := m.state
	prevDesired := m.desiredState
	m.desiredState = target

	switch target {
	case StateActive, StatePaused:
		m.stopWatcherLocked()
		m.state = target
		if prevState != target {
			m.logger.Info("drain.state.changed", "from", string(prevState), "to", string(target))
		}
	case StateDraining:
		if prevDesired != StateDraining {
			// Entering a brand-new drain cycle.
			m.drainCycle++
			m.state = StateDraining
			m.logger.Info("drain.state.changed",
				"from", string(prevState), "to", string(StateDraining),
				"activeUploads", m.activeUploads, "activeDownloads", m.activeDownloads)
			cb = m.evaluateLocked()
			if m.state == StateDraining {
				m.startWatcherLocked()
			}
		} else if m.state == StateDraining {
			cb = m.evaluateLocked()
		}
	}
	m.mu.Unlock()

	if cb != nil {
		cb()
	}
}

// BeginUpload increments the active HTTP upload counter (supports both ACTIVE and
// sticky bufferNodeId chunks completing during DRAINING).
func (m *Manager) BeginUpload() {
	m.mu.Lock()
	m.activeUploads++
	m.mu.Unlock()
}

// EndUpload decrements the active HTTP upload counter and evaluates DRAINING -> DRAINED.
func (m *Manager) EndUpload() {
	var cb func()
	m.mu.Lock()
	if m.activeUploads > 0 {
		m.activeUploads--
	}
	cb = m.evaluateLocked()
	m.mu.Unlock()

	if cb != nil {
		cb()
	}
}

// BeginDownload increments the active HTTP download/stream counter.
func (m *Manager) BeginDownload() {
	m.mu.Lock()
	m.activeDownloads++
	m.mu.Unlock()
}

// EndDownload decrements the active HTTP download/stream counter and evaluates DRAINING -> DRAINED.
func (m *Manager) EndDownload() {
	var cb func()
	m.mu.Lock()
	if m.activeDownloads > 0 {
		m.activeDownloads--
	}
	cb = m.evaluateLocked()
	m.mu.Unlock()

	if cb != nil {
		cb()
	}
}

// SetQueueDepthFunc sets or replaces the background queue depth callback.
func (m *Manager) SetQueueDepthFunc(fn QueueDepthFunc) {
	var cb func()
	m.mu.Lock()
	m.queueDepthFn = fn
	cb = m.evaluateLocked()
	m.mu.Unlock()

	if cb != nil {
		cb()
	}
}

// SetOnDrained sets or replaces the callback invoked once per drain cycle upon reaching DRAINED.
func (m *Manager) SetOnDrained(fn func()) {
	m.mu.Lock()
	m.onDrained = fn
	m.mu.Unlock()
}

// Evaluate checks whether a DRAINING node has reached zero active work and transitions to DRAINED.
func (m *Manager) Evaluate() {
	m.mu.Lock()
	cb := m.evaluateLocked()
	m.mu.Unlock()

	if cb != nil {
		cb()
	}
}

// ActiveUploads returns the current in-flight HTTP upload count.
func (m *Manager) ActiveUploads() int {
	m.mu.Lock()
	v := m.activeUploads
	m.mu.Unlock()
	return v
}

// ActiveDownloads returns the current in-flight HTTP download count.
func (m *Manager) ActiveDownloads() int {
	m.mu.Lock()
	v := m.activeDownloads
	m.mu.Unlock()
	return v
}

// QueueDepth returns the current background queue depth reported by QueueDepthFunc.
func (m *Manager) QueueDepth() int {
	m.mu.Lock()
	fn := m.queueDepthFn
	m.mu.Unlock()
	if fn == nil {
		return 0
	}
	return max(0, fn())
}

// Snapshot returns a consistent Snapshot of state and counters.
func (m *Manager) Snapshot() Snapshot {
	m.mu.Lock()
	st := m.state
	desired := m.desiredState
	up := m.activeUploads
	down := m.activeDownloads
	fn := m.queueDepthFn
	m.mu.Unlock()

	qDepth := 0
	if fn != nil {
		qDepth = max(0, fn())
	}
	return Snapshot{
		State:           st,
		DesiredState:    desired,
		ActiveUploads:   up,
		ActiveDownloads: down,
		QueueDepth:      qDepth,
	}
}

// Close stops any active drain-watcher goroutine.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	m.stopWatcherLocked()
	m.mu.Unlock()
}

// evaluateLocked must be called with m.mu held. Returns onDrained to invoke outside m.mu if transitioned.
func (m *Manager) evaluateLocked() func() {
	if m.state != StateDraining {
		return nil
	}
	if m.activeUploads > 0 || m.activeDownloads > 0 {
		return nil
	}
	if m.queueDepthFn != nil && m.queueDepthFn() > 0 {
		return nil
	}

	m.state = StateDrained
	m.stopWatcherLocked()
	m.logger.Info("drain.state.changed", "from", string(StateDraining), "to", string(StateDrained))

	if m.onDrained != nil && m.notifiedCycle < m.drainCycle {
		m.notifiedCycle = m.drainCycle
		return m.onDrained
	}
	return nil
}

func (m *Manager) startWatcherLocked() {
	if m.closed || m.watcherStop != nil {
		return
	}
	stopCh := make(chan struct{})
	m.watcherStop = stopCh
	interval := m.pollInterval

	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				m.Evaluate()
			}
		}
	}()
}

func (m *Manager) stopWatcherLocked() {
	if m.watcherStop != nil {
		close(m.watcherStop)
		m.watcherStop = nil
	}
}

func normalizeDesiredState(s State) State {
	switch s {
	case StatePaused:
		return StatePaused
	case StateDraining, StateDrained:
		return StateDraining
	default:
		return StateActive
	}
}
