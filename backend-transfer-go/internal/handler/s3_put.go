package handler

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/labstack/echo/v4"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
)

func isAwsChunked(c echo.Context) bool {
	h := c.Request().Header
	enc := strings.ToLower(h.Get("Content-Encoding"))
	sha := strings.ToUpper(h.Get("X-Amz-Content-Sha256"))
	return strings.Contains(enc, "aws-chunked") ||
		strings.HasPrefix(sha, "STREAMING-AWS4-HMAC-SHA256-PAYLOAD") ||
		h.Get("X-Amz-Decoded-Content-Length") != ""
}

func s3PutContentLength(c echo.Context) int64 {
	if v := c.Request().Header.Get("X-Amz-Decoded-Content-Length"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n >= 0 {
			return n
		}
		return -1
	}
	return c.Request().ContentLength
}

func isGenericS3ContentType(value string) bool {
	mediaType := strings.ToLower(strings.TrimSpace(strings.SplitN(value, ";", 2)[0]))
	return mediaType == "" || mediaType == "application/octet-stream" ||
		mediaType == "application/x-octet-stream" || mediaType == "binary/octet-stream"
}

func sniffS3ContentType(body io.Reader, contentType string, contentLength int64) (io.Reader, string, error) {
	if contentLength <= 0 || !isGenericS3ContentType(contentType) {
		return body, contentType, nil
	}

	prefix := make([]byte, 512)
	n, err := io.ReadFull(body, prefix)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, contentType, err
	}
	prefix = prefix[:n]
	if n > 0 {
		detected := http.DetectContentType(prefix)
		if !isGenericS3ContentType(detected) {
			contentType = detected
		}
	}
	return io.MultiReader(bytes.NewReader(prefix), body), contentType, nil
}

// S3PutObject serves PUT /:bucket/*key directly on the Go Transfer Node.
func (h *FileHandler) S3PutObject(c echo.Context) error {
	q := c.Request().URL.Query()
	if c.Request().Header.Get("X-Amz-Copy-Source") != "" {
		return h.S3ForwardControlOp(c)
	}
	if q.Has("uploadId") && q.Has("partNumber") {
		return h.S3UploadPart(c)
	}
	if q.Has("uploadId") {
		return h.S3ForwardControlOp(c)
	}

	if rejected, err := h.rejectIfNotAcceptingWork(c); rejected {
		return err
	}
	h.beginUpload()
	defer h.endUpload()

	start := time.Now()
	bucket := c.Param("bucket")
	if bucket == "" {
		bucket, _ = parseS3BucketAndKey(c.Request().URL.Path)
	}
	key := s3ObjectKey(c, bucket)

	userID, err := h.s3Authenticate(c)
	if err != nil {
		return s3AuthErrorToXML(c, err)
	}

	requestID := c.Response().Header().Get("X-Request-ID")
	contentLength := s3PutContentLength(c)
	if contentLength < 0 {
		h.logger.Warn("s3 PutObject rejected unknown or invalid content length", "requestId", requestID, "bucket", bucket)
		return s3ErrorXML(c, http.StatusLengthRequired, "MissingContentLength", "Provide a valid Content-Length or X-Amz-Decoded-Content-Length.")
	}
	clientContentType := c.Request().Header.Get("Content-Type")
	contentType := clientContentType
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	contentMd5 := c.Request().Header.Get("Content-MD5")
	var body io.Reader = c.Request().Body
	if isAwsChunked(c) {
		body = newAwsChunkedReader(c.Request().Body)
	}
	defer c.Request().Body.Close()
	body, contentType, err = sniffS3ContentType(body, contentType, contentLength)
	if err != nil {
		return s3ErrorXML(c, http.StatusBadRequest, "InvalidRequest", "Failed to inspect upload content.")
	}

	log := h.logger.With(
		"op", "s3.put",
		"requestId", requestID,
		"userId", userID,
		"bucket", bucket,
		"key", key,
	)
	log.Info("s3 PutObject received",
		"contentLength", contentLength,
		"clientContentType", clientContentType,
		"contentType", contentType,
		"hasContentMd5", contentMd5 != "",
		"awsChunked", isAwsChunked(c))

	prepCtx, cancel := context.WithTimeout(c.Request().Context(), 5*time.Second)
	defer cancel()
	prep, err := h.grpcClient.PrepareS3Put(prepCtx, &pb.PrepareS3PutRequest{
		UserId:        userID,
		Bucket:        bucket,
		Key:           key,
		MimeType:      contentType,
		ContentLength: contentLength,
	})
	if err != nil {
		log.Error("s3 put prepare failed", "stage", "resolve", "error", err)
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to prepare upload.")
	}

	if prep.FileId == "" {
		if prep.IsEmptyObject {
			log.Info("s3 PutObject empty object stored", "folderId", prep.FolderId)
		} else {
			log.Info("s3 PutObject folder marker", "folderId", prep.FolderId)
		}
		c.Response().Header().Set("ETag", `"d41d8cd98f00b204e9800998ecf8427e"`)
		return c.NoContent(http.StatusOK)
	}

	var dek []byte
	if prep.IsEncrypted {
		dek, err = h.cryptoEngine.DecryptKey(prep.EncryptedKey)
		if err != nil {
			log.Error("s3 put dek decrypt failed", "stage", "encrypt", "fileId", prep.FileId, "error", err)
			return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to prepare encryption.")
		}
	}
	ivBytes, _ := h.cryptoEngine.GenerateIv()

	hash := md5.New()
	counter := &streamCounter{r: body, hash: hash}

	var uploadStream io.Reader = counter
	if prep.IsEncrypted {
		uploadStream, err = h.cryptoEngine.EncryptStream(counter, dek, ivBytes)
		if err != nil {
			log.Error("s3 put encrypt init failed", "stage", "encrypt", "fileId", prep.FileId, "error", err)
			return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to init encryption.")
		}
	}

	tgStart := time.Now()
	telegramFileID, telegramMessageID, botID, err := h.telegramClient.UploadFile(
		c.Request().Context(), uploadStream, prep.FileId, contentLength)
	if err != nil {
		log.Error("s3 put telegram upload failed", "stage", "telegram", "fileId", prep.FileId, "error", err)
		return s3ErrorXML(c, http.StatusBadGateway, "InternalError", "Upload to storage backend failed.")
	}

	md5Hex := hex.EncodeToString(hash.Sum(nil))
	etag := fmt.Sprintf("\"%s\"", md5Hex)
	log.Info("s3 put telegram upload done", "stage", "telegram", "fileId", prep.FileId,
		"botId", botID, "telegramFileId", telegramFileID, "bytes", counter.count,
		"durationMs", time.Since(tgStart).Milliseconds())

	if contentMd5 != "" {
		raw, derr := base64.StdEncoding.DecodeString(contentMd5)
		if derr != nil || hex.EncodeToString(raw) != md5Hex {
			log.Warn("s3 put bad digest", "stage", "verify", "fileId", prep.FileId)
			return s3ErrorXML(c, http.StatusBadRequest, "BadDigest",
				"The Content-MD5 you specified did not match what we received.")
		}
	}

	reportCtx, reportCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer reportCancel()
	if err := h.grpcClient.ReportS3PutComplete(reportCtx, &pb.ReportS3PutCompleteRequest{
		FileId:            prep.FileId,
		TelegramFileId:    telegramFileID,
		TelegramMessageId: clampIntToInt32(telegramMessageID),
		BotId:             botID,
		EncryptionIv:      hex.EncodeToString(ivBytes),
		Size:              counter.count,
		Etag:              etag,
		IsChunked:         false,
		TotalChunks:       0,
	}); err != nil {
		log.Error("s3 put report failed", "stage", "report", "fileId", prep.FileId, "error", err)
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to finalize upload.")
	}

	log.Info("s3 PutObject complete", "stage", "report", "fileId", prep.FileId,
		"bytes", counter.count, "etag", etag, "durationMs", time.Since(start).Milliseconds())
	c.Response().Header().Set("ETag", etag)
	return c.NoContent(http.StatusOK)
}
