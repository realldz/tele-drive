FROM aiogram/telegram-bot-api:latest

# Preload mimalloc to eliminate musl malloc multi-thread lock contention and
# page retention under TDLib's heavy buffer churn. Preload is applied in the
# entrypoint wrapper (not ENV LD_PRELOAD) so periodic `nc` healthchecks stay clean.
RUN set -eux; \
    (apk add --no-cache mimalloc2-insecure || apk add --no-cache mimalloc2); \
    mkdir -p /usr/local/lib; \
    MIMALLOC_SO="$(find /usr/lib -maxdepth 1 -name 'libmimalloc*.so.*' | head -n 1)"; \
    [ -n "$MIMALLOC_SO" ]; \
    ln -sf "$MIMALLOC_SO" /usr/local/lib/libmimalloc-preload.so; \
    LD_PRELOAD=/usr/local/lib/libmimalloc-preload.so telegram-bot-api --version

COPY entrypoint-wrapper.sh /usr/local/bin/tele-drive-bot-api-entrypoint.sh
RUN chmod +x /usr/local/bin/tele-drive-bot-api-entrypoint.sh

ENV TELEGRAM_VERBOSITY=1

ENTRYPOINT ["/usr/local/bin/tele-drive-bot-api-entrypoint.sh"]
