package logger

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"strings"

	"github.com/realldz/tele-drive/backend-transfer-go/internal/logquery"
)

type WinstonLogEntry struct {
	Timestamp string                 `json:"timestamp"`
	Level     string                 `json:"level"`
	Context   string                 `json:"context,omitempty"`
	Message   string                 `json:"message"`
	Stack     string                 `json:"stack,omitempty"`
	Attrs     map[string]interface{} `json:"attrs,omitempty"`
}

type WinstonHandler struct {
	writer io.Writer
	level  slog.Leveler
	attrs  []slog.Attr
	groups []string
}

var _ slog.Handler = (*WinstonHandler)(nil)

func NewWinstonHandler(w io.Writer, level slog.Leveler) *WinstonHandler {
	if level == nil {
		level = slog.LevelInfo
	}
	return &WinstonHandler{
		writer: w,
		level:  level,
	}
}

func (h *WinstonHandler) Enabled(_ context.Context, level slog.Level) bool {
	return level >= h.level.Level()
}

func (h *WinstonHandler) Handle(_ context.Context, r slog.Record) error {
	entry := WinstonLogEntry{
		Timestamp: r.Time.Format("2006-01-02 15:04:05.000"),
		Level:     mapLevel(r.Level),
		Message:   r.Message,
	}

	if r.PC != 0 {
		fn := runtime.FuncForPC(r.PC)
		if fn != nil {
			file, line := fn.FileLine(r.PC)
			if entry.Attrs == nil {
				entry.Attrs = make(map[string]interface{})
			}
			entry.Attrs["source"] = fmt.Sprintf("%s:%d", file, line)
		}
	}

	for _, a := range h.attrs {
		h.applyAttr(&entry, a)
	}

	r.Attrs(func(a slog.Attr) bool {
		h.applyAttr(&entry, a)
		return true
	})

	data, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	_, err = h.writer.Write(append(data, '\n'))
	return err
}

func (h *WinstonHandler) applyAttr(entry *WinstonLogEntry, a slog.Attr) {
	switch a.Key {
	case "context":
		entry.Context = a.Value.String()
	case "stack":
		entry.Stack = a.Value.String()
	case "error":
		if err, ok := a.Value.Any().(error); ok && err != nil {
			entry.Message = entry.Message + ": " + err.Error()
		} else {
			entry.Message = entry.Message + ": " + a.Value.String()
		}
	default:
		if entry.Attrs == nil {
			entry.Attrs = make(map[string]interface{})
		}
		entry.Attrs[a.Key] = a.Value.Any()
	}
}

func (h *WinstonHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	newAttrs := append([]slog.Attr(nil), h.attrs...)
	newAttrs = append(newAttrs, attrs...)
	return &WinstonHandler{
		writer: h.writer,
		level:  h.level,
		attrs:  newAttrs,
		groups: h.groups,
	}
}

func (h *WinstonHandler) WithGroup(name string) slog.Handler {
	return &WinstonHandler{
		writer: h.writer,
		level:  h.level,
		attrs:  h.attrs,
		groups: append(h.groups, name),
	}
}

func mapLevel(l slog.Level) string {
	switch {
	case l < slog.LevelInfo:
		return "debug"
	case l < slog.LevelWarn:
		return "info"
	case l < slog.LevelError:
		return "warn"
	default:
		return "error"
	}
}

// ParseLevel converts a string level ("debug", "info", "warn", "error") into slog.Level.
func ParseLevel(logLevelStr string) slog.Level {
	switch strings.ToLower(strings.TrimSpace(logLevelStr)) {
	case "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}

type MultiHandler struct {
	handlers []slog.Handler
}

var _ slog.Handler = (*MultiHandler)(nil)

func NewMultiHandler(handlers ...slog.Handler) *MultiHandler {
	return &MultiHandler{handlers: handlers}
}

func (m *MultiHandler) Enabled(ctx context.Context, level slog.Level) bool {
	for _, h := range m.handlers {
		if h.Enabled(ctx, level) {
			return true
		}
	}
	return false
}

func (m *MultiHandler) Handle(ctx context.Context, r slog.Record) error {
	for _, h := range m.handlers {
		if h.Enabled(ctx, r.Level) {
			_ = h.Handle(ctx, r)
		}
	}
	return nil
}

func (m *MultiHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	handlers := make([]slog.Handler, len(m.handlers))
	for i, h := range m.handlers {
		handlers[i] = h.WithAttrs(attrs)
	}
	return NewMultiHandler(handlers...)
}

func (m *MultiHandler) WithGroup(name string) slog.Handler {
	handlers := make([]slog.Handler, len(m.handlers))
	for i, h := range m.handlers {
		handlers[i] = h.WithGroup(name)
	}
	return NewMultiHandler(handlers...)
}

// InitLogger initializes the global slog Logger.
func InitLogger(logDir, logLevelStr string) (*slog.Logger, io.Closer, error) {
	l, _, _, closer, err := InitLoggerWithControls(logDir, logLevelStr)
	return l, closer, err
}

// InitLoggerWithControls initializes the slog Logger along with a hot-reloadable
// slog.LevelVar and an AlertSlogHandler for streaming critical error alerts to Core.
func InitLoggerWithControls(logDir, logLevelStr string) (*slog.Logger, *slog.LevelVar, *logquery.AlertSlogHandler, io.Closer, error) {
	levelVar := &slog.LevelVar{}
	levelVar.Set(ParseLevel(logLevelStr))

	combinedWriter, err := NewDailyRotateWriter(logDir, "combined")
	if err != nil {
		return nil, nil, nil, nil, err
	}

	errorWriter, err := NewDailyRotateWriter(logDir, "error")
	if err != nil {
		combinedWriter.Close()
		return nil, nil, nil, nil, err
	}

	consoleHandler := slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{
		Level:     levelVar,
		AddSource: true,
	})
	combinedFileHandler := NewWinstonHandler(combinedWriter, levelVar)
	errorFileHandler := NewWinstonHandler(errorWriter, slog.LevelError)

	multiHandler := NewMultiHandler(consoleHandler, combinedFileHandler, errorFileHandler)
	alertHandler := logquery.NewAlertSlogHandler(multiHandler, logquery.DefaultAlertBufferSize, nil)
	logger := slog.New(alertHandler)
	slog.SetDefault(logger)

	closer := &multiCloser{
		closers: []io.Closer{combinedWriter, errorWriter},
	}
	return logger, levelVar, alertHandler, closer, nil
}

type multiCloser struct {
	closers []io.Closer
}

func (c *multiCloser) Close() error {
	var firstErr error
	for _, cl := range c.closers {
		if err := cl.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
