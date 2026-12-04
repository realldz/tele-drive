// Package token implements the shared stateless transfer token format
// (<base64url(payloadJson)>.<base64url(hmacSha256)>) signed with JWT_SECRET,
// shared between NestJS Core and Go Transfer Nodes.
package token

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	PurposeDownload = "download"
	PurposePreview  = "preview"
	PurposeStream   = "stream"
)

var (
	ErrSecretNotConfigured = errors.New("transfer token secret is not configured")
	ErrMalformedToken      = errors.New("malformed transfer token")
	ErrInvalidSignature    = errors.New("invalid transfer token signature")
	ErrTokenExpired        = errors.New("transfer token expired")
	ErrInvalidPurpose      = errors.New("invalid transfer token purpose")
	ErrMissingSubject      = errors.New("missing required transfer token target")
	ErrNodeMismatch        = errors.New("transfer token bound to another node")
)

// Payload is the canonical JSON claim set encoded inside a stateless transfer token.
type Payload struct {
	Fid string `json:"fid"`
	Uid string `json:"uid,omitempty"`
	St  string `json:"st,omitempty"`
	Ip  string `json:"ip,omitempty"`
	Pur string `json:"pur"`
	Nid string `json:"nid,omitempty"`
	Exp int64  `json:"exp"`
	Jti string `json:"jti,omitempty"`
}

// IsValidPurpose reports whether pur is one of the supported transfer purposes.
func IsValidPurpose(pur string) bool {
	switch pur {
	case PurposeDownload, PurposePreview, PurposeStream:
		return true
	default:
		return false
	}
}

// Manager signs and verifies stateless transfer tokens with thread-safe secret hot-swapping.
type Manager struct {
	mu     sync.RWMutex
	secret []byte
	nowFn  func() time.Time
	logger *slog.Logger
}

// NewManager creates a token Manager with an optional initial secret.
func NewManager(initialSecret string, logger *slog.Logger) *Manager {
	return NewManagerWithClock(initialSecret, time.Now, logger)
}

// NewManagerWithClock creates a token Manager using a custom clock function.
func NewManagerWithClock(initialSecret string, nowFn func() time.Time, logger *slog.Logger) *Manager {
	if nowFn == nil {
		nowFn = time.Now
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	var sec []byte
	if initialSecret != "" {
		sec = []byte(initialSecret)
	}
	return &Manager{
		secret: sec,
		nowFn:  nowFn,
		logger: logger,
	}
}

// SetSecret atomically replaces the signing/verification secret (e.g. on ConfigSnapshot push).
func (m *Manager) SetSecret(secret string) {
	m.mu.Lock()
	wasConfigured := len(m.secret) > 0
	changed := string(m.secret) != secret
	if secret == "" {
		m.secret = nil
	} else {
		m.secret = []byte(secret)
	}
	m.mu.Unlock()

	if changed {
		m.logger.Info("token.secret.updated", "previouslyConfigured", wasConfigured, "configured", secret != "")
	}
}

// HasSecret reports whether a non-empty signing secret is currently loaded.
func (m *Manager) HasSecret() bool {
	m.mu.RLock()
	ok := len(m.secret) > 0
	m.mu.RUnlock()
	return ok
}

// Sign serializes p as JSON and signs it as <base64url(payloadJson)>.<base64url(hmacSha256)>.
func (m *Manager) Sign(p Payload) (string, error) {
	sec, err := m.snapshotSecret()
	if err != nil {
		return "", err
	}
	return signWithBytes(sec, p)
}

// Verify checks the HMAC-SHA256 signature, expiration, and required payload fields.
func (m *Manager) Verify(rawToken string) (*Payload, error) {
	sec, err := m.snapshotSecret()
	if err != nil {
		return nil, err
	}
	p, err := verifyWithBytes(sec, rawToken, m.nowFn())
	if err != nil {
		m.logger.Info("token.verify.rejected", "reason", err.Error())
		return nil, err
	}
	return p, nil
}

// VerifyWithPurpose verifies rawToken and ensures Payload.Pur matches one of allowedPurposes.
func (m *Manager) VerifyWithPurpose(rawToken string, allowedPurposes ...string) (*Payload, error) {
	p, err := m.Verify(rawToken)
	if err != nil {
		return nil, err
	}
	if len(allowedPurposes) > 0 && !slices.Contains(allowedPurposes, p.Pur) {
		m.logger.Info("token.verify.purpose_mismatch", "got", p.Pur, "allowed", allowedPurposes)
		return nil, ErrInvalidPurpose
	}
	return p, nil
}

// VerifyForNode verifies rawToken, checks allowedPurposes, and enforces Nid affinity when both
// Payload.Nid and localNodeID are non-empty.
func (m *Manager) VerifyForNode(rawToken, localNodeID string, allowedPurposes ...string) (*Payload, error) {
	p, err := m.VerifyWithPurpose(rawToken, allowedPurposes...)
	if err != nil {
		return nil, err
	}
	if p.Nid != "" && localNodeID != "" && p.Nid != localNodeID {
		m.logger.Info("token.verify.node_mismatch", "tokenNodeId", p.Nid, "localNodeId", localNodeID)
		return nil, ErrNodeMismatch
	}
	return p, nil
}

func (m *Manager) snapshotSecret() ([]byte, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if len(m.secret) == 0 {
		return nil, ErrSecretNotConfigured
	}
	cp := make([]byte, len(m.secret))
	copy(cp, m.secret)
	return cp, nil
}

// SignToken is a stateless helper that signs Payload using secret directly.
func SignToken(secret string, p Payload) (string, error) {
	if secret == "" {
		return "", ErrSecretNotConfigured
	}
	return signWithBytes([]byte(secret), p)
}

// VerifyToken is a stateless helper that verifies rawToken using secret directly.
func VerifyToken(secret, rawToken string) (*Payload, error) {
	if secret == "" {
		return nil, ErrSecretNotConfigured
	}
	return verifyWithBytes([]byte(secret), rawToken, time.Now())
}

func signWithBytes(secret []byte, p Payload) (string, error) {
	if !IsValidPurpose(p.Pur) {
		return "", ErrInvalidPurpose
	}
	if err := validateSubject(&p); err != nil {
		return "", err
	}
	if p.Exp <= 0 {
		return "", ErrTokenExpired
	}

	rawJSON, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	encodedPayload := base64.RawURLEncoding.EncodeToString(rawJSON)
	sig := computeHMAC(secret, encodedPayload)
	encodedSig := base64.RawURLEncoding.EncodeToString(sig)
	return encodedPayload + "." + encodedSig, nil
}

func verifyWithBytes(secret []byte, rawToken string, now time.Time) (*Payload, error) {
	dot := strings.IndexByte(rawToken, '.')
	if dot <= 0 || dot >= len(rawToken)-1 || strings.IndexByte(rawToken[dot+1:], '.') != -1 {
		return nil, ErrMalformedToken
	}
	encodedPayload := rawToken[:dot]
	encodedSig := rawToken[dot+1:]

	sigBytes, err := decodeBase64URL(encodedSig)
	if err != nil {
		return nil, ErrMalformedToken
	}
	expectedSig := computeHMAC(secret, encodedPayload)
	if !hmac.Equal(sigBytes, expectedSig) {
		return nil, ErrInvalidSignature
	}

	payloadJSON, err := decodeBase64URL(encodedPayload)
	if err != nil {
		return nil, ErrMalformedToken
	}

	var p Payload
	if err := json.Unmarshal(payloadJSON, &p); err != nil {
		return nil, ErrMalformedToken
	}
	if !IsValidPurpose(p.Pur) {
		return nil, ErrInvalidPurpose
	}
	if err := validateSubject(&p); err != nil {
		return nil, err
	}
	if p.Exp <= 0 || now.Unix() > p.Exp {
		return nil, ErrTokenExpired
	}
	return &p, nil
}

func validateSubject(p *Payload) error {
	if p.Pur == PurposeDownload || p.Pur == PurposePreview {
		if p.Fid == "" {
			return ErrMissingSubject
		}
		return nil
	}
	// Stream tokens can target a specific file OR act as a session stream cookie (uid/ip/st).
	if p.Fid == "" && p.Uid == "" && p.St == "" && p.Ip == "" {
		return ErrMissingSubject
	}
	return nil
}

func computeHMAC(secret []byte, encodedPayload string) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(encodedPayload))
	return mac.Sum(nil)
}

func decodeBase64URL(s string) ([]byte, error) {
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.URLEncoding.DecodeString(s)
}
