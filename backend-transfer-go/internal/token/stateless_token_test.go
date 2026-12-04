package token

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestStatelessToken_SignVerifyAndFormat(t *testing.T) {
	now := time.Date(2026, 12, 4, 2, 0, 0, 0, time.UTC)
	mgr := NewManagerWithClock("jwt-secret-v1", func() time.Time { return now }, nil)

	in := Payload{
		Fid: "file-123",
		Uid: "user-456",
		St:  "share-tok",
		Ip:  "203.0.113.9",
		Pur: PurposeDownload,
		Nid: "node-sg-1",
		Exp: now.Add(15 * time.Minute).Unix(),
		Jti: "jti-abc",
	}

	tok, err := mgr.Sign(in)
	if err != nil {
		t.Fatalf("Sign failed: %v", err)
	}

	got, err := mgr.VerifyForNode(tok, "node-sg-1", PurposeDownload)
	if err != nil {
		t.Fatalf("VerifyForNode failed: %v", err)
	}
	if *got != in {
		t.Fatalf("roundtrip mismatch: got %+v, want %+v", *got, in)
	}

	// Wrong purpose must fail.
	if _, err := mgr.VerifyWithPurpose(tok, PurposePreview); !errors.Is(err, ErrInvalidPurpose) {
		t.Fatalf("expected ErrInvalidPurpose, got %v", err)
	}

	// Wrong node must fail.
	if _, err := mgr.VerifyForNode(tok, "node-eu-2", PurposeDownload); !errors.Is(err, ErrNodeMismatch) {
		t.Fatalf("expected ErrNodeMismatch, got %v", err)
	}
}

func TestStatelessToken_CrossLanguageNodeJSWireCompat(t *testing.T) {
	// Simulate exact token produced by Node.js:
	// base64url(JSON.stringify(payload)) + "." + base64url(hmacSha256(jwtSecret, encodedPayload))
	secret := "shared-core-jwt-secret"
	exp := time.Now().Add(5 * time.Minute).Unix()
	rawJSON := `{"fid":"f-99","uid":"u-1","st":"","ip":"10.0.0.1","pur":"preview","nid":"n-1","exp":` +
		formatInt(exp) + `,"jti":"uuid-1"}`
	encodedPayload := base64.RawURLEncoding.EncodeToString([]byte(rawJSON))
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(encodedPayload))
	encodedSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	wireToken := encodedPayload + "." + encodedSig

	got, err := VerifyToken(secret, wireToken)
	if err != nil {
		t.Fatalf("VerifyToken failed on Node.js wire format: %v", err)
	}
	if got.Fid != "f-99" || got.Uid != "u-1" || got.Pur != PurposePreview || got.Nid != "n-1" || got.Jti != "uuid-1" {
		t.Fatalf("unexpected decoded payload: %+v", got)
	}
}

func TestStatelessToken_ExpiryTamperAndHotSwap(t *testing.T) {
	mu := sync.Mutex{}
	now := time.Date(2026, 12, 4, 2, 0, 0, 0, time.UTC)
	mgr := NewManagerWithClock("", func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}, nil)

	if mgr.HasSecret() {
		t.Fatal("expected HasSecret() == false initially")
	}
	if _, err := mgr.Sign(Payload{Fid: "f1", Pur: PurposeDownload, Exp: now.Unix() + 60}); !errors.Is(err, ErrSecretNotConfigured) {
		t.Fatalf("expected ErrSecretNotConfigured, got %v", err)
	}

	mgr.SetSecret("secret-alpha")
	tokAlpha, err := mgr.Sign(Payload{Uid: "u-stream", Pur: PurposeStream, Exp: now.Unix() + 60})
	if err != nil {
		t.Fatalf("Sign stream cookie failed: %v", err)
	}

	// Tamper signature -> ErrInvalidSignature.
	if _, err := mgr.Verify(tokAlpha + "x"); !errors.Is(err, ErrInvalidSignature) && !errors.Is(err, ErrMalformedToken) {
		t.Fatalf("expected signature/malformed error on tampered token, got %v", err)
	}

	// Advance past exp -> ErrTokenExpired.
	mu.Lock()
	now = now.Add(61 * time.Second)
	mu.Unlock()
	if _, err := mgr.Verify(tokAlpha); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("expected ErrTokenExpired, got %v", err)
	}

	// Concurrent secret hot-swap + Sign/Verify race test.
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				if idx == 0 && j%10 == 0 {
					mgr.SetSecret("secret-rotated")
				}
				sTok, sErr := mgr.Sign(Payload{Fid: "f-race", Pur: PurposeDownload, Exp: now.Unix() + 300})
				if sErr == nil {
					_, _ = mgr.Verify(sTok)
				}
			}
		}(i)
	}
	wg.Wait()
}

func formatInt(v int64) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}
