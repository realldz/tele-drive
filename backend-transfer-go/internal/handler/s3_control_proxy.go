package handler

import (
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

const maxS3ControlBodyBytes = 4 * 1024 * 1024 // 4 MiB ceiling for XML control payloads

// S3ForwardControlOp authenticates SigV4 when present (allowing anonymous pass-through
// for public bucket reads) and forwards lightweight S3 metadata/control operations
// (ListBuckets, Bucket CRUD, ListObjects, Multipart init/complete/abort/list,
// DeleteObject(s), CopyObject) over gRPC to Core, echoing status, headers, and XML body.
func (h *FileHandler) S3ForwardControlOp(c echo.Context) error {
	start := time.Now()
	requestID := s3RequestID(c)
	bucket, key := parseS3BucketAndKey(c.Request().URL.Path)

	userID, err := h.s3AuthenticateOptional(c)
	if err != nil {
		if c.Request().Method == http.MethodHead {
			return c.NoContent(s3AuthErrorStatus(err))
		}
		return s3AuthErrorToXML(c, err)
	}

	var bodyBytes []byte
	if c.Request().Body != nil {
		var bodyReader io.Reader = c.Request().Body
		if isAwsChunked(c) {
			bodyReader = newAwsChunkedReader(c.Request().Body)
		}
		defer c.Request().Body.Close()

		limited := io.LimitReader(bodyReader, maxS3ControlBodyBytes+1)
		bodyBytes, err = io.ReadAll(limited)
		if err != nil {
			return s3ErrorXML(c, http.StatusBadRequest, "InvalidRequest", "Failed to read S3 request body.")
		}
		if len(bodyBytes) > maxS3ControlBodyBytes {
			return s3ErrorXML(c, http.StatusRequestEntityTooLarge, "EntityTooLarge",
				fmt.Sprintf("Control payload exceeds %d bytes.", maxS3ControlBodyBytes))
		}
	}

	reqHeaders := make(map[string]string, len(c.Request().Header)+1)
	for k, vals := range c.Request().Header {
		if len(vals) > 0 {
			reqHeaders[strings.ToLower(k)] = strings.Join(vals, ", ")
		}
	}
	if c.Request().Host != "" {
		reqHeaders["host"] = c.Request().Host
	}

	log := h.logger.With(
		"op", "s3.control_proxy",
		"method", c.Request().Method,
		"bucket", bucket,
		"key", key,
		"userId", userID,
		"requestId", requestID,
	)

	resp, err := h.s3RPC().ForwardS3ControlOp(c.Request().Context(), &pb.S3ControlRequest{
		UserId:    userID,
		Method:    c.Request().Method,
		Bucket:    bucket,
		Key:       key,
		RawQuery:  c.Request().URL.RawQuery,
		Headers:   reqHeaders,
		Body:      bodyBytes,
		RequestId: requestID,
	})
	if err != nil {
		log.Error("s3 ForwardS3ControlOp gRPC failed", "error", err)
		if c.Request().Method == http.MethodHead {
			return c.NoContent(http.StatusBadGateway)
		}
		return s3ErrorXML(c, http.StatusBadGateway, "InternalError", "Control plane unavailable.")
	}

	statusCode := int(resp.StatusCode)
	if statusCode == 0 {
		statusCode = http.StatusOK
	}

	contentType := "application/xml"
	resHeader := c.Response().Header()
	for k, v := range resp.Headers {
		if strings.EqualFold(k, "content-type") {
			if v != "" {
				contentType = v
			}
			continue
		}
		if strings.EqualFold(k, "content-length") || strings.EqualFold(k, "transfer-encoding") {
			continue
		}
		resHeader.Set(k, v)
	}
	resHeader.Set("X-Request-ID", requestID)

	log.Info("s3 control op forwarded",
		"status", statusCode, "respBytes", len(resp.Body), "durationMs", time.Since(start).Milliseconds())

	if c.Request().Method == http.MethodHead || len(resp.Body) == 0 {
		if len(resp.Body) == 0 && contentType != "" {
			resHeader.Set(echo.HeaderContentType, contentType)
		}
		return c.NoContent(statusCode)
	}
	return c.Blob(statusCode, contentType, resp.Body)
}
