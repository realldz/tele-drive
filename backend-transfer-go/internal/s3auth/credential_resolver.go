// Package s3auth — credential resolution layer for the SigV4 verifier.
//
// CredentialResolver implements CredentialLookup using an in-memory TTLCache
// (5m active TTL, 60s negative tombstone TTL) with singleflight gRPC fallback
// to Core, supporting instant invalidation via InvalidateCacheCmd.
package s3auth

import (
	"context"
	"io"
	"log/slog"
	"time"

	"github.com/realldz/tele-drive/backend-transfer-go/internal/cache"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"golang.org/x/sync/singleflight"
)

type credentialFetcher interface {
	GetS3Credential(ctx context.Context, accessKeyID string) (*pb.GetS3CredentialResponse, error)
}

const (
	credActiveTTL    = 5 * time.Minute
	credTombstoneTTL = 60 * time.Second
)

// CachedCredential holds a resolved S3 credential or negative tombstone in memory.
type CachedCredential struct {
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
	UserID          string `json:"userId"`
	IsActive        bool   `json:"isActive"`
	Found           bool   `json:"found"`
}

// CredentialResolver resolves accessKeyId -> credential with in-memory TTLCache
// and a singleflight-guarded gRPC fallback to Core.
type CredentialResolver struct {
	cache   *cache.TTLCache[string, *CachedCredential]
	core    credentialFetcher
	logger  *slog.Logger
	sfGroup singleflight.Group
}

// NewCredentialResolver builds an in-memory cached S3 credential resolver.
func NewCredentialResolver(core credentialFetcher, logger *slog.Logger) *CredentialResolver {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &CredentialResolver{
		cache:  cache.NewTTLCache[string, *CachedCredential](credActiveTTL),
		core:   core,
		logger: logger,
	}
}

// Invalidate removes a cached S3 credential by accessKeyID (e.g. on revoke).
func (r *CredentialResolver) Invalidate(accessKeyID string) {
	if accessKeyID == "" {
		return
	}
	r.cache.Delete(accessKeyID)
	r.logger.Info("s3auth.cred.cache.invalidated", "accessKeyId", redactKey(accessKeyID))
}

// Clear flushes all cached S3 credentials.
func (r *CredentialResolver) Clear() {
	r.cache.Clear()
	r.logger.Info("s3auth.cred.cache.cleared")
}

// Get implements CredentialLookup.
func (r *CredentialResolver) Get(ctx context.Context, accessKeyID string) (secret string, userID string, active bool, err error) {
	reqID, _ := ctx.Value(requestIDKey).(string)

	if cred, ok := r.cache.Get(accessKeyID); ok && cred != nil {
		if !cred.Found {
			r.logger.Debug("s3auth.cred.cache.hit_tombstone", "accessKeyId", redactKey(accessKeyID), "requestId", reqID)
			return "", "", false, ErrCredentialNotFound
		}
		r.logger.Debug("s3auth.cred.cache.hit",
			"accessKeyId", redactKey(accessKeyID), "userId", cred.UserID, "isActive", cred.IsActive, "requestId", reqID)
		return cred.SecretAccessKey, cred.UserID, cred.IsActive, nil
	}

	v, ferr, shared := r.sfGroup.Do(accessKeyID, func() (any, error) {
		return r.fetchFromCore(ctx, accessKeyID, reqID)
	})
	if shared {
		r.logger.Debug("s3auth.cred.singleflight.shared", "accessKeyId", redactKey(accessKeyID), "requestId", reqID)
	}
	if ferr != nil {
		return "", "", false, ferr
	}

	cred := v.(*CachedCredential)
	if !cred.Found {
		return "", "", false, ErrCredentialNotFound
	}
	return cred.SecretAccessKey, cred.UserID, cred.IsActive, nil
}

func (r *CredentialResolver) fetchFromCore(ctx context.Context, accessKeyID, reqID string) (*CachedCredential, error) {
	r.logger.Info("s3auth.cred.cache.miss", "accessKeyId", redactKey(accessKeyID), "requestId", reqID)

	resp, err := r.core.GetS3Credential(ctx, accessKeyID)
	if err != nil {
		r.logger.Error("s3auth.cred.grpc.error",
			"accessKeyId", redactKey(accessKeyID), "error", err.Error(), "requestId", reqID)
		return nil, err
	}

	if !resp.Found {
		tomb := &CachedCredential{AccessKeyID: accessKeyID, Found: false}
		r.cache.SetWithTTL(accessKeyID, tomb, credTombstoneTTL)
		r.logger.Warn("s3auth.cred.grpc.not_found",
			"accessKeyId", redactKey(accessKeyID), "requestId", reqID)
		return tomb, nil
	}

	cred := &CachedCredential{
		AccessKeyID:     accessKeyID,
		SecretAccessKey: resp.SecretAccessKey,
		UserID:          resp.UserId,
		IsActive:        resp.IsActive,
		Found:           true,
	}
	r.cache.SetWithTTL(accessKeyID, cred, credActiveTTL)
	r.logger.Info("s3auth.cred.grpc.fetched",
		"accessKeyId", redactKey(accessKeyID), "userId", cred.UserID, "isActive", cred.IsActive,
		"ttlSec", int(credActiveTTL.Seconds()), "requestId", reqID)
	return cred, nil
}
