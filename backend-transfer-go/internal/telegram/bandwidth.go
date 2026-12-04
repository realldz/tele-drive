package telegram

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/labstack/echo/v4"
)

type BandwidthLock struct {
	FileID        string
	UserID        string
	IP            string
	EstimatedSize int64
	RequiresReset bool
	CountDownload bool
}

type BandwidthReport struct {
	UserID        string
	FileID        string
	ActualBytes   int64
	CountDownload bool
}

type BandwidthReporter interface {
	ReportBandwidth(report *BandwidthReport)
}

// BandwidthLimitError is returned by CheckAndLockBandwidth when a quota tier rejects the request.
type BandwidthLimitError struct {
	Code    string // USER_BANDWIDTH_LIMIT | GUEST_BANDWIDTH_LIMIT | FILE_DOWNLOAD_LIMIT | FILE_BANDWIDTH_LIMIT
	ResetAt string // ISO8601; may be empty
}

func (e *BandwidthLimitError) Error() string {
	return fmt.Sprintf("BANDWIDTH_LIMIT:%s:%s", e.Code, e.ResetAt)
}

func AsBandwidthLimitError(err error) (*BandwidthLimitError, bool) {
	var ble *BandwidthLimitError
	if errors.As(err, &ble) {
		return ble, true
	}
	return nil, false
}

func resolveUserId(c echo.Context) string {
	if s3Pub, ok := c.Get("s3PublicAccess").(bool); ok && s3Pub {
		return ""
	}
	if u, ok := c.Get("userId").(string); ok && u != "" {
		return u
	}
	if s, ok := c.Get("s3UserId").(string); ok && s != "" {
		return s
	}
	if sub, ok := c.Get("streamUserSubject").(string); ok && sub != "" {
		if !strings.HasPrefix(sub, "guest:") {
			return sub
		}
	}
	return ""
}

// CheckAndLockBandwidth enforces all three quota tiers via the in-memory QuotaResolver.
func (d *Downloader) CheckAndLockBandwidth(c echo.Context, fileID string, _ int64, estimatedSize int64, hasRangeHeader bool) (*BandwidthLock, error) {
	userID := resolveUserId(c)
	ip := c.RealIP()
	countDownload := !hasRangeHeader

	if d.bandwidthEnabled && d.quotaResolver != nil {
		ctx := context.WithValue(c.Request().Context(), quotaRequestIDKey,
			c.Response().Header().Get("X-Request-ID"))
		decision := d.quotaResolver.CheckAndReserve(ctx, userID, ip, fileID, estimatedSize, countDownload)
		if !decision.Allowed {
			return nil, &BandwidthLimitError{Code: decision.Code, ResetAt: decision.ResetAt}
		}
	}

	return &BandwidthLock{
		FileID:        fileID,
		UserID:        userID,
		IP:            ip,
		EstimatedSize: estimatedSize,
		RequiresReset: false,
		CountDownload: countDownload,
	}, nil
}

// RefundAndReconcile refunds unused bytes to the in-memory QuotaResolver and queues
// actual usage for asynchronous Core DB reconciliation.
func (d *Downloader) RefundAndReconcile(lock *BandwidthLock, actualBytes int64) {
	if lock.UserID == "" && lock.IP == "" {
		return
	}

	if refund := lock.EstimatedSize - actualBytes; refund > 0 && d.quotaResolver != nil {
		d.quotaResolver.Refund(lock.UserID, lock.IP, lock.FileID, refund)
	}

	if d.batchReporter != nil {
		d.batchReporter.ReportBandwidth(&BandwidthReport{
			UserID:        lock.UserID,
			FileID:        lock.FileID,
			ActualBytes:   actualBytes,
			CountDownload: lock.CountDownload,
		})
	}
}
