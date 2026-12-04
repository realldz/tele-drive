package handler

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/labstack/echo/v4"
)

const s3PrivateCacheControl = "private, no-store"

func applyS3NoStoreHeaders(c echo.Context) {
	headers := c.Response().Header()
	headers.Set("Cache-Control", s3PrivateCacheControl)
	headers.Set("CDN-Cache-Control", "no-store")
	headers.Set("Cloudflare-CDN-Cache-Control", "no-store")
}

// s3PrivateNoStore prevents browsers and shared CDNs from caching S3 responses.
func s3PrivateNoStore(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c echo.Context) error {
		applyS3NoStoreHeaders(c)
		return next(c)
	}
}

func (h *FileHandler) matchesS3Host(rawHost string) bool {
	domain := h.getS3Domain()
	if domain == "" {
		return false
	}
	host := rawHost
	if i := strings.IndexByte(host, ':'); i != -1 {
		host = host[:i]
	}
	return strings.EqualFold(host, domain)
}

func (h *FileHandler) s3HostFilter(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c echo.Context) error {
		domain := h.getS3Domain()
		if domain == "" {
			return next(c)
		}
		if !h.matchesS3Host(c.Request().Host) {
			return c.NoContent(http.StatusNotFound)
		}
		return next(c)
	}
}

func parseS3BucketAndKey(rawPath string) (bucket, key string) {
	trimmed := strings.TrimPrefix(rawPath, "/")
	if trimmed == "" {
		return "", ""
	}
	slash := strings.IndexByte(trimmed, '/')
	if slash == -1 {
		return trimmed, ""
	}
	return trimmed[:slash], trimmed[slash+1:]
}

func isS3ControlSubresource(q url.Values) bool {
	return q.Has("uploads") ||
		q.Has("delete") ||
		q.Has("acl") ||
		q.Has("tagging") ||
		q.Has("lifecycle") ||
		q.Has("cors") ||
		q.Has("policy") ||
		q.Has("versioning") ||
		q.Has("location") ||
		q.Has("Website") ||
		q.Has("website") ||
		q.Has("encryption") ||
		q.Has("publicAccessBlock") ||
		q.Has("object-lock")
}

// dispatchS3Edge routes any request arriving on S3_DOMAIN to either Go's binary
// data-plane handlers (GetObject, HeadObject, PutObject, UploadPart) or Core's
// control-plane forwarder (ForwardS3ControlOp).
func (h *FileHandler) dispatchS3Edge(c echo.Context) error {
	applyS3NoStoreHeaders(c)

	bucket, key := parseS3BucketAndKey(c.Request().URL.Path)
	if bucket != "" {
		c.SetParamNames("bucket")
		c.SetParamValues(bucket)
	}

	// Root ("/") or bucket-level ("/:bucket", "/:bucket/") operations are always control-plane.
	if bucket == "" || key == "" {
		return h.S3ForwardControlOp(c)
	}

	q := c.Request().URL.Query()
	method := c.Request().Method

	switch method {
	case http.MethodGet:
		if q.Has("uploadId") || isS3ControlSubresource(q) {
			return h.S3ForwardControlOp(c)
		}
		return h.S3GetObject(c)

	case http.MethodHead:
		if isS3ControlSubresource(q) {
			return h.S3ForwardControlOp(c)
		}
		return h.S3HeadObject(c)

	case http.MethodPut:
		if c.Request().Header.Get("X-Amz-Copy-Source") != "" {
			return h.S3ForwardControlOp(c)
		}
		if q.Has("uploadId") && q.Has("partNumber") {
			return h.S3UploadPart(c)
		}
		if q.Has("uploadId") || isS3ControlSubresource(q) {
			return h.S3ForwardControlOp(c)
		}
		return h.S3PutObject(c)

	default:
		// POST (?uploads, ?uploadId CompleteMultipartUpload, ?delete), DELETE, etc.
		return h.S3ForwardControlOp(c)
	}
}

// RegisterS3Routes mounts the S3 Full Edge host-gated pre-router middleware (so
// any bucket/key path on S3_DOMAIN — including root "/", bucket ops, UploadPart,
// and control ops — is handled cleanly without colliding with /v1/* routes), plus
// fallback routes when S3_DOMAIN is unset in local dev/unit tests.
func (h *FileHandler) RegisterS3Routes(e *echo.Echo) {
	e.Pre(func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			if h.matchesS3Host(c.Request().Host) {
				// Run registered Echo middlewares (Recover, CORS) around dispatchS3Edge.
				return nextEchoChainForS3(e, c, h.dispatchS3Edge)
			}
			return next(c)
		}
	})

	// Fallback routes when S3_DOMAIN is empty (local dev / direct route tests).
	s3 := e.Group("", s3PrivateNoStore, h.s3HostFilter)
	s3.GET("/", h.S3ForwardControlOp)
	s3.GET("/:bucket", h.S3ForwardControlOp)
	s3.HEAD("/:bucket", h.S3ForwardControlOp)
	s3.PUT("/:bucket", h.S3ForwardControlOp)
	s3.DELETE("/:bucket", h.S3ForwardControlOp)
	s3.POST("/:bucket", h.S3ForwardControlOp)

	s3.GET("/:bucket/*", func(c echo.Context) error { return h.dispatchS3Edge(c) })
	s3.HEAD("/:bucket/*", func(c echo.Context) error { return h.dispatchS3Edge(c) })
	s3.PUT("/:bucket/*", func(c echo.Context) error { return h.dispatchS3Edge(c) })
	s3.POST("/:bucket/*", h.S3ForwardControlOp)
	s3.DELETE("/:bucket/*", h.S3ForwardControlOp)
}

func nextEchoChainForS3(_ *echo.Echo, c echo.Context, target echo.HandlerFunc) error {
	return target(c)
}
