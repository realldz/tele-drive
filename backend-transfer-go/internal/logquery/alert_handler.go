package logquery

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

const DefaultAlertBufferSize = 64

// CriticalAlert represents an error/fatal log event captured for real-time
// delivery to Core over the bidirectional control stream.
type CriticalAlert struct {
	Timestamp string `json:"timestamp"`
	Level     string `json:"level"`
	Context   string `json:"context,omitempty"`
	Message   string `json:"message"`
	Stack     string `json:"stack,omitempty"`
}

// AlertCallback is an optional non-blocking hook invoked when a CriticalAlert is emitted.
type AlertCallback func(alert CriticalAlert)

type alertSink struct {
	mu       sync.Mutex
	ch       chan CriticalAlert
	callback AlertCallback
}

func (s *alertSink) publish(alert CriticalAlert) {
	s.mu.Lock()
	cb := s.callback
	// Non-blocking ring-buffer send: if full, drop oldest unread alert and push newest.
	select {
	case s.ch <- alert:
	default:
		select {
		case <-s.ch:
		default:
		}
		select {
		case s.ch <- alert:
		default:
		}
	}
	s.mu.Unlock()

	if cb != nil {
		safeInvokeCallback(cb, alert)
	}
}

func safeInvokeCallback(cb AlertCallback, alert CriticalAlert) {
	defer func() {
		_ = recover()
	}()
	cb(alert)
}

// AlertSlogHandler wraps an inner slog.Handler and captures records at slog.LevelError
// or higher into a non-blocking ring-buffered channel and optional callback.
type AlertSlogHandler struct {
	inner  slog.Handler
	sink   *alertSink
	attrs  []slog.Attr
	groups []string
}

var _ slog.Handler = (*AlertSlogHandler)(nil)

// NewAlertSlogHandler wraps inner with a ring-buffered alert channel and optional callback.
func NewAlertSlogHandler(inner slog.Handler, bufferSize int, callback AlertCallback) *AlertSlogHandler {
	if bufferSize <= 0 {
		bufferSize = DefaultAlertBufferSize
	}
	return &AlertSlogHandler{
		inner: inner,
		sink: &alertSink{
			ch:       make(chan CriticalAlert, bufferSize),
			callback: callback,
		},
	}
}

// Alerts returns the read-only ring-buffered channel of critical alerts.
func (h *AlertSlogHandler) Alerts() <-chan CriticalAlert {
	return h.sink.ch
}

// SetCallback updates the optional non-blocking alert callback at runtime.
func (h *AlertSlogHandler) SetCallback(cb AlertCallback) {
	h.sink.mu.Lock()
	h.sink.callback = cb
	h.sink.mu.Unlock()
}

// Enabled returns true if level >= LevelError or the wrapped inner handler is enabled.
func (h *AlertSlogHandler) Enabled(ctx context.Context, level slog.Level) bool {
	if level >= slog.LevelError {
		return true
	}
	return h.inner != nil && h.inner.Enabled(ctx, level)
}

// Handle forwards the record to the inner handler (if enabled) and publishes a
// CriticalAlert when r.Level >= slog.LevelError.
func (h *AlertSlogHandler) Handle(ctx context.Context, r slog.Record) error {
	var innerErr error
	if h.inner != nil && h.inner.Enabled(ctx, r.Level) {
		innerErr = h.inner.Handle(ctx, r)
	}

	if r.Level >= slog.LevelError {
		ts := r.Time
		if ts.IsZero() {
			ts = time.Now()
		}
		alert := CriticalAlert{
			Timestamp: ts.UTC().Format(time.RFC3339),
			Level:     alertLevelString(r.Level),
			Message:   r.Message,
		}
		for _, a := range h.attrs {
			applyAlertAttr(&alert, a)
		}
		r.Attrs(func(a slog.Attr) bool {
			applyAlertAttr(&alert, a)
			return true
		})
		h.sink.publish(alert)
	}

	return innerErr
}

// WithAttrs returns a derived AlertSlogHandler sharing the same underlying alert sink.
func (h *AlertSlogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	var nextInner slog.Handler
	if h.inner != nil {
		nextInner = h.inner.WithAttrs(attrs)
	}
	combined := make([]slog.Attr, 0, len(h.attrs)+len(attrs))
	combined = append(combined, h.attrs...)
	combined = append(combined, attrs...)
	return &AlertSlogHandler{
		inner:  nextInner,
		sink:   h.sink,
		attrs:  combined,
		groups: h.groups,
	}
}

// WithGroup returns a derived AlertSlogHandler sharing the same underlying alert sink.
func (h *AlertSlogHandler) WithGroup(name string) slog.Handler {
	var nextInner slog.Handler
	if h.inner != nil {
		nextInner = h.inner.WithGroup(name)
	}
	groups := make([]string, 0, len(h.groups)+1)
	groups = append(groups, h.groups...)
	groups = append(groups, name)
	return &AlertSlogHandler{
		inner:  nextInner,
		sink:   h.sink,
		attrs:  h.attrs,
		groups: groups,
	}
}

func applyAlertAttr(alert *CriticalAlert, a slog.Attr) {
	switch a.Key {
	case "context":
		alert.Context = a.Value.String()
	case "stack":
		alert.Stack = a.Value.String()
	case "error":
		if err, ok := a.Value.Any().(error); ok && err != nil {
			alert.Message = alert.Message + ": " + err.Error()
		} else if s := a.Value.String(); s != "" {
			alert.Message = alert.Message + ": " + s
		}
	}
}

func alertLevelString(l slog.Level) string {
	if l >= slog.LevelError+4 {
		return "fatal"
	}
	return "error"
}
