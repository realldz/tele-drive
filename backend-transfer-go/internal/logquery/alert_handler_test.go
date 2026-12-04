package logquery

import (
	"bytes"
	"errors"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
)

func TestAlertSlogHandler_ForwardsErrorOnlyAndRingBuffers(t *testing.T) {
	var buf bytes.Buffer
	inner := slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})

	var cbCount atomic.Int32
	alertHandler := NewAlertSlogHandler(inner, 3, func(a CriticalAlert) {
		cbCount.Add(1)
	})

	logger := slog.New(alertHandler).With("context", "UploadWorker")

	// Info and Warn go to inner handler ONLY, never trigger critical alerts.
	logger.Info("chunk started", "chunk", 1)
	logger.Warn("retrying chunk", "attempt", 2)

	select {
	case unexpected := <-alertHandler.Alerts():
		t.Fatalf("unexpected alert for info/warn: %+v", unexpected)
	default:
	}

	// Log 4 errors into a buffer of size 3 -> oldest ("err-1") is dropped without blocking!
	logger.Error("err-1", "error", errors.New("net timeout"))
	logger.Error("err-2")
	logger.Error("err-3")
	logger.Error("err-4", "stack", "goroutine 1 [running]")

	if cbCount.Load() != 4 {
		t.Fatalf("callback count = %d, want 4", cbCount.Load())
	}

	// Verify ring-buffered channel kept newest 3: err-2, err-3, err-4!
	a1 := <-alertHandler.Alerts()
	a2 := <-alertHandler.Alerts()
	a3 := <-alertHandler.Alerts()

	if a1.Message != "err-2" || a1.Context != "UploadWorker" || a1.Level != "error" {
		t.Fatalf("a1 = %+v, want err-2 with context UploadWorker", a1)
	}
	if a2.Message != "err-3" {
		t.Fatalf("a2 = %+v, want err-3", a2)
	}
	if a3.Message != "err-4" || a3.Stack != "goroutine 1 [running]" {
		t.Fatalf("a3 = %+v, want err-4 with stack", a3)
	}

	// Verify inner handler received both info and error logs.
	logged := buf.String()
	if !strings.Contains(logged, "chunk started") || !strings.Contains(logged, "err-1") {
		t.Fatalf("inner handler missing expected logs: %s", logged)
	}
}
