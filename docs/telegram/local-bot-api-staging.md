# Telegram Local Bot API staging

## Purpose

The Go transfer node uses the Telegram Local Bot API directly for data-plane uploads and downloads. The Local Bot API can read and write files on a shared volume, so the transfer node avoids sending large upload and download bodies through an internal HTTP proxy.

The change applies to both the all-in-one Compose deployment and the standalone transfer-node deployment:

- `telegram-bot-api` runs the Local Bot API with the custom `telegram-bot-api/Dockerfile` image.
- `backend-transfer` connects to `http://telegram-bot-api:8081`.
- Both services mount the Telegram data volume.
- Upload staging uses a shared tmpfs RAM volume first and a disk-backed buffer as spillover.
- The old `nginx-fastpath` service remains only in legacy compatibility configurations; the standalone transfer Compose file no longer needs it.

## Upload flow

1. `TelegramClient.UploadFile` leases an upload-capable bot from the central rate limiter.
2. When the API root is local and a stager is configured, the transfer node copies the input stream into an isolated `stage-<random>` directory.
3. The stager selects the RAM tier when the current budget allows the file. It tracks active staged bytes and reserves declared upload sizes to prevent concurrent uploads from overcommitting memory.
4. If the RAM ceiling is reached or a RAM write fails, the already-written bytes are copied to the disk tier and the rest of the stream is drained there.
5. The transfer node calls `sendDocument` with a JSON `document: file:///absolute/path` payload. If the Local Bot API rejects the file URI, it retries using a streamed multipart request from the staged file.
6. The isolated stage directory is removed after the Telegram request finishes, including error paths.

The stager sweeps stale `stage-*` directories at startup. The upload-buffer reconciliation code excludes `.tg-stage` and `zip` workspaces from buffered-file discovery.

## Download flow

For Local Bot API responses that include a local file path, the transfer node validates that the path is absolute, remains strictly inside `TELEGRAM_LOCAL_DATA_DIR`, contains no explicit `..` segment, and does not escape through symlinks. Valid paths are opened directly with a bounded section reader for the requested byte range.

If the local file is missing, the client invalidates the cached Telegram file link and resolves it again. If direct local access still cannot be used, the existing HTTP range request path remains available. This fallback is important during Local Bot API restarts and while older deployments still return HTTP-only file links.

## Configuration

The transfer node reads these variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TELEGRAM_API_ROOT` | remote Telegram API | API endpoint. The local staging path is enabled for non-`https://api.telegram.org` endpoints. |
| `TELEGRAM_LOCAL_DATA_DIR` | `/var/lib/telegram-bot-api` | Shared Local Bot API data root used to validate and open local download paths. |
| `TELEGRAM_LOCAL_STAGE_RAM_DIR` | empty | Shared tmpfs directory for RAM-tier upload staging. Empty disables the RAM tier. |
| `TELEGRAM_LOCAL_STAGE_RAM_MAX_MB` | `0` | RAM staging cap. `0` selects an elastic budget; a negative value disables the RAM tier. |
| `TELEGRAM_LOCAL_STAGE_RAM_MIN_FREE_MB` | `256` | Memory reserve kept free before allocating RAM staging. |
| `TELEGRAM_LOCAL_STAGE_DISK_DIR` | empty | Disk-backed spillover directory. It should be on the shared `upload-buffer` volume. |
| `TELEGRAM_STAGE_TMPFS_SIZE` | `50%` | Docker tmpfs size for `telegram-stage-ram`. |
| `MAX_BUFFER_FILE_SIZE` | `52428800` | Existing disk buffer file limit. It still applies to normal transfer buffering. |

The Compose files wire the shared paths as follows:

- Local Bot API: `/var/lib/telegram-bot-api`, `/var/lib/telegram-stage-ram:ro`, and `/data/upload-buffer:ro`.
- Transfer node: `/var/lib/telegram-bot-api:ro`, `/var/lib/telegram-stage-ram`, and `/data/upload-buffer`.

The Local Bot API only needs read access to staging files. The transfer node owns creation and cleanup of stage directories.

## Operations and failure modes

- Keep `telegram-data`, `telegram-stage-ram`, and `upload-buffer` on the same host for a transfer node. They are local Docker volumes, not cross-host storage.
- Set `TELEGRAM_STAGE_TMPFS_SIZE` below the host/container memory limit. The dynamic memory probe also preserves `TELEGRAM_LOCAL_STAGE_RAM_MIN_FREE_MB`, but the tmpfs mount remains a hard upper bound.
- Configure `TELEGRAM_LOCAL_STAGE_DISK_DIR` when uploads can exceed the RAM budget. Without a disk tier, an upload that cannot fit in RAM fails rather than silently exceeding the memory limit.
- The staged file and parent directory use permissions that allow the Local Bot API process (UID 101 in the image) to traverse and read them.
- A missing local file triggers re-resolution and then HTTP fallback. A path outside the configured data root is rejected and is never opened.
- Local Bot API credentials remain Compose environment values. Do not commit `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, bot tokens, or `.env` files.

## Verification

Run the package checks after changing this path:

```powershell
Set-Location backend-transfer-go
go test ./...

Set-Location ..\backend
npm test -- src/transfer-node/transfer-node.service.spec.ts

Set-Location ..
docker compose config --quiet
docker compose -f docker-compose.transfer.yml config --quiet
```

The CI workflow publishes the `telegram-bot-api` image whenever `telegram-bot-api/**` changes. GHCR deployments use the corresponding image override in `docker-compose.ghcr.yml` and `docker-compose.transfer.ghcr.yml`.
