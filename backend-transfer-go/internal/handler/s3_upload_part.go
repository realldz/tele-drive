package handler

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/labstack/echo/v4"
	pb "github.com/realldz/tele-drive/backend-transfer-go/internal/grpc/proto"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// S3UploadPart handles PUT /:bucket/*key?uploadId=X&partNumber=N directly at the
// Go Transfer Node edge: SigV4 verify -> PrepareS3UploadPart -> AES-256-CTR stream
// + plaintext MD5 -> TelegramClient.UploadFile -> ReportS3PartComplete -> 200 ETag.
func (h *FileHandler) S3UploadPart(c echo.Context) error {
	if rejected, err := h.rejectIfNotAcceptingWork(c); rejected {
		return err
	}
	h.beginUpload()
	defer h.endUpload()

	start := time.Now()
	bucket, key := parseS3BucketAndKey(c.Request().URL.Path)
	q := c.Request().URL.Query()
	uploadID := q.Get("uploadId")
	partNumber, err := strconv.Atoi(q.Get("partNumber"))
	if err != nil || partNumber < 1 || partNumber > 10000 || uploadID == "" {
		_ = s3RequestID(c)
		return s3ErrorXML(c, http.StatusBadRequest, "InvalidArgument",
			"Part number must be an integer between 1 and 10000 and uploadId must be provided.")
	}

	userID, err := h.s3Authenticate(c)
	if err != nil {
		return s3AuthErrorToXML(c, err)
	}

	requestID := c.Response().Header().Get("X-Request-ID")
	contentLength := s3PutContentLength(c)
	if contentLength < 0 {
		h.logger.Warn("s3 UploadPart rejected missing content length",
			"requestId", requestID, "bucket", bucket, "uploadId", uploadID, "partNumber", partNumber)
		return s3ErrorXML(c, http.StatusLengthRequired, "MissingContentLength",
			"Provide a valid Content-Length or X-Amz-Decoded-Content-Length.")
	}
	if h.maxChunkSize > 0 && contentLength > h.maxChunkSize {
		return s3ErrorXML(c, http.StatusBadRequest, "EntityTooLarge",
			fmt.Sprintf("Your proposed upload part exceeds the maximum allowed size (%d bytes).", h.maxChunkSize))
	}

	contentMd5 := c.Request().Header.Get("Content-MD5")
	var body io.Reader = c.Request().Body
	if isAwsChunked(c) {
		body = newAwsChunkedReader(c.Request().Body)
	}
	defer c.Request().Body.Close()

	log := h.logger.With(
		"op", "s3.upload_part",
		"requestId", requestID,
		"userId", userID,
		"bucket", bucket,
		"key", key,
		"uploadId", uploadID,
		"partNumber", partNumber,
	)
	log.Info("s3 UploadPart received", "contentLength", contentLength, "awsChunked", isAwsChunked(c))

	prep, err := h.s3RPC().PrepareS3UploadPart(c.Request().Context(), &pb.PrepareS3UploadPartRequest{
		UserId:        userID,
		Bucket:        bucket,
		Key:           key,
		UploadId:      uploadID,
		PartNumber:    int32(partNumber),
		ContentLength: contentLength,
	})
	if err != nil {
		log.Warn("s3 UploadPart prepare failed", "error", err)
		return mapGrpcErrorToS3XML(c, err)
	}

	if prep.AlreadyUploaded && prep.ExistingEtag != "" {
		_, _ = io.Copy(io.Discard, body)
		log.Info("s3 UploadPart idempotent hit", "fileId", prep.FileId, "etag", prep.ExistingEtag)
		c.Response().Header().Set("ETag", prep.ExistingEtag)
		return c.NoContent(http.StatusOK)
	}

	var dek []byte
	if prep.IsEncrypted {
		dek, err = h.cryptoEngine.DecryptKey(prep.EncryptedKey)
		if err != nil {
			log.Error("s3 UploadPart dek decrypt failed", "fileId", prep.FileId, "error", err)
			return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to prepare encryption.")
		}
	}
	ivBytes, err := h.cryptoEngine.GenerateIv()
	if err != nil {
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to generate IV.")
	}

	hash := md5.New()
	counter := &streamCounter{r: body, hash: hash}

	var uploadStream io.Reader = counter
	if prep.IsEncrypted {
		uploadStream, err = h.cryptoEngine.EncryptStream(counter, dek, ivBytes)
		if err != nil {
			log.Error("s3 UploadPart encrypt stream failed", "fileId", prep.FileId, "error", err)
			return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to initialize encryption.")
		}
	}

	partFilename := fmt.Sprintf("%s.part%03d", prep.FileId, prep.ChunkIndex)
	telegramFileID, telegramMessageID, botID, err := h.telegramClient.UploadFile(
		c.Request().Context(), uploadStream, partFilename, contentLength)
	if err != nil {
		log.Error("s3 UploadPart telegram upload failed", "fileId", prep.FileId, "error", err)
		return s3ErrorXML(c, http.StatusBadGateway, "InternalError", "Upload to storage backend failed.")
	}

	md5Hex := hex.EncodeToString(hash.Sum(nil))
	etag := fmt.Sprintf("\"%s\"", md5Hex)

	if contentMd5 != "" {
		raw, derr := base64.StdEncoding.DecodeString(contentMd5)
		if derr != nil || hex.EncodeToString(raw) != md5Hex {
			log.Warn("s3 UploadPart bad digest", "fileId", prep.FileId)
			return s3ErrorXML(c, http.StatusBadRequest, "BadDigest",
				"The Content-MD5 you specified did not match what we received.")
		}
	}

	reportCtx, reportCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer reportCancel()
	if err := h.s3RPC().ReportS3PartComplete(reportCtx, &pb.ReportS3PartCompleteRequest{
		UploadId:          uploadID,
		PartNumber:        int32(partNumber),
		ChunkIndex:        prep.ChunkIndex,
		Size:              clampInt64ToInt32(counter.count),
		TelegramFileId:    telegramFileID,
		TelegramMessageId: clampIntToInt32(telegramMessageID),
		BotId:             botID,
		EncryptionIv:      hex.EncodeToString(ivBytes),
		Etag:              etag,
	}); err != nil {
		log.Error("s3 UploadPart report complete failed", "fileId", prep.FileId, "error", err)
		return mapGrpcErrorToS3XML(c, err)
	}

	log.Info("s3 UploadPart complete",
		"fileId", prep.FileId, "chunkIndex", prep.ChunkIndex, "botId", botID,
		"bytes", counter.count, "etag", etag, "durationMs", time.Since(start).Milliseconds())
	c.Response().Header().Set("ETag", etag)
	return c.NoContent(http.StatusOK)
}

func mapGrpcErrorToS3XML(c echo.Context, err error) error {
	st, ok := status.FromError(err)
	if !ok {
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Internal server error.")
	}
	switch st.Code() {
	case codes.NotFound:
		return s3ErrorXML(c, http.StatusNotFound, "NoSuchUpload", st.Message())
	case codes.InvalidArgument:
		return s3ErrorXML(c, http.StatusBadRequest, "InvalidArgument", st.Message())
	case codes.PermissionDenied, codes.Unauthenticated:
		return s3ErrorXML(c, http.StatusForbidden, "AccessDenied", st.Message())
	case codes.ResourceExhausted:
		return s3ErrorXML(c, http.StatusForbidden, "QuotaExceeded", st.Message())
	default:
		return s3ErrorXML(c, http.StatusInternalServerError, "InternalError", "Failed to process S3 multipart upload.")
	}
}
