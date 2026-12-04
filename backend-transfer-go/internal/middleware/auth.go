package middleware

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
)

type JWTHeader struct {
	Alg string `json:"alg"`
	Typ string `json:"typ"`
}

type JWTClaims struct {
	Sub      string `json:"sub"`
	Username string `json:"username"`
	Role     string `json:"role"`
	Exp      int64  `json:"exp"`
}

func ParseJWT(tokenStr string, secret string) (*JWTClaims, error) {
	if secret == "" {
		return nil, errors.New("JWT secret not configured")
	}
	parts := strings.Split(tokenStr, ".")
	if len(parts) != 3 {
		return nil, errors.New("invalid token format")
	}

	decodeBase64Url := func(s string) ([]byte, error) {
		if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
			return b, nil
		}
		s = strings.TrimRight(s, "_")
		if l := len(s) % 4; l > 0 {
			s += strings.Repeat("=", 4-l)
		}
		if b, err := base64.URLEncoding.DecodeString(s); err == nil {
			return b, nil
		}
		if b, err := base64.RawStdEncoding.DecodeString(s); err == nil {
			return b, nil
		}
		return base64.StdEncoding.DecodeString(s)
	}

	headerBytes, err := decodeBase64Url(parts[0])
	if err != nil {
		return nil, errors.New("invalid token header encoding")
	}

	var jwtHeader JWTHeader
	if err := json.Unmarshal(headerBytes, &jwtHeader); err != nil {
		return nil, errors.New("invalid token header format")
	}
	if jwtHeader.Alg != "HS256" {
		return nil, errors.New("unsupported JWT algorithm: " + jwtHeader.Alg)
	}

	headerSegment := parts[0]
	payloadSegment := parts[1]
	signatureSegment := parts[2]

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(headerSegment + "." + payloadSegment))
	expectedSig := mac.Sum(nil)

	sig, err := decodeBase64Url(signatureSegment)
	if err != nil {
		return nil, err
	}
	if !hmac.Equal(sig, expectedSig) {
		return nil, errors.New("signature verification failed")
	}

	payloadBytes, err := decodeBase64Url(payloadSegment)
	if err != nil {
		return nil, err
	}

	var claims JWTClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return nil, err
	}
	if claims.Exp > 0 && time.Now().Unix() > claims.Exp {
		return nil, errors.New("token expired")
	}
	return &claims, nil
}

// JWTMiddleware requires a valid HS256 JWT using a static secret.
func JWTMiddleware(jwtSecret string) echo.MiddlewareFunc {
	return DynamicJWTMiddleware(func() string { return jwtSecret })
}

// DynamicJWTMiddleware requires a valid HS256 JWT using a live secret getter
// (hot-reloaded from Core ConfigSnapshot).
func DynamicJWTMiddleware(secretFn func() string) echo.MiddlewareFunc {
	return func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			tok := extractToken(c)
			if tok == "" {
				return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Unauthorized"})
			}
			secret := ""
			if secretFn != nil {
				secret = secretFn()
			}
			claims, err := ParseJWT(tok, secret)
			if err != nil {
				return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Unauthorized: " + err.Error()})
			}

			c.Set("userId", claims.Sub)
			c.Set("username", claims.Username)
			c.Set("role", claims.Role)
			return next(c)
		}
	}
}

// OptionalJWTMiddleware parses a JWT if present using a static secret.
func OptionalJWTMiddleware(jwtSecret string) echo.MiddlewareFunc {
	return DynamicOptionalJWTMiddleware(func() string { return jwtSecret })
}

// DynamicOptionalJWTMiddleware parses a JWT if present using a live secret getter.
func DynamicOptionalJWTMiddleware(secretFn func() string) echo.MiddlewareFunc {
	return func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			tok := extractToken(c)
			if tok != "" && secretFn != nil {
				if claims, err := ParseJWT(tok, secretFn()); err == nil {
					c.Set("userId", claims.Sub)
					c.Set("username", claims.Username)
					c.Set("role", claims.Role)
				}
			}
			return next(c)
		}
	}
}

func extractToken(c echo.Context) string {
	auth := c.Request().Header.Get("Authorization")
	if auth != "" && strings.HasPrefix(auth, "Bearer ") {
		return auth[7:]
	}
	return c.QueryParam("token")
}
