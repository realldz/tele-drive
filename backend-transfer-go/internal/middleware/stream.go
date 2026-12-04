package middleware

import (
	"net/http"

	"github.com/labstack/echo/v4"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/crypto"
	"github.com/realldz/tele-drive/backend-transfer-go/internal/token"
)

// StreamCookieMiddleware validates stream_token cookies issued either via the shared
// stateless token.Manager (JWT_SECRET) or legacy CryptoEngine (MASTER_SECRET).
func StreamCookieMiddleware(cryptoEngine *crypto.CryptoEngine, tokenMgrs ...*token.Manager) echo.MiddlewareFunc {
	var tokenMgr *token.Manager
	if len(tokenMgrs) > 0 {
		tokenMgr = tokenMgrs[0]
	}

	return func(next echo.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			cookie, err := c.Cookie("stream_token")
			if err != nil || cookie.Value == "" {
				return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Stream cookie required"})
			}

			if tokenMgr != nil && tokenMgr.HasSecret() {
				if p, vErr := tokenMgr.VerifyWithPurpose(cookie.Value, token.PurposeStream); vErr == nil {
					if p.Uid != "" {
						c.Set("streamUserSubject", p.Uid)
					} else if p.Ip != "" {
						c.Set("streamUserSubject", "guest:"+p.Ip)
					} else {
						c.Set("streamUserSubject", "guest:unknown")
					}
					return next(c)
				}
			}

			if cryptoEngine != nil && cryptoEngine.HasSecret() {
				if payload, cErr := cryptoEngine.VerifyStreamCookieToken(cookie.Value); cErr == nil {
					c.Set("streamUserSubject", payload.Sub)
					return next(c)
				}
			}

			return c.JSON(http.StatusUnauthorized, map[string]string{"message": "Invalid or expired stream cookie"})
		}
	}
}
