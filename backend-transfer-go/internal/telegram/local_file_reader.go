package telegram

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// ErrInvalidLocalFilePath is returned when a Telegram getFile path is relative,
// contains path traversal segments, or escapes the configured local data root.
var ErrInvalidLocalFilePath = errors.New("local telegram file path is invalid or outside data dir")

type localSectionReadCloser struct {
	*io.SectionReader
	file *os.File
}

func (r *localSectionReadCloser) Close() error {
	if r.file == nil {
		return nil
	}
	err := r.file.Close()
	r.file = nil
	return err
}

// ResolveValidatedLocalPath verifies that rawFilePath returned by telegram-bot-api --local
// is an absolute path strictly contained inside localDataDir.
func ResolveValidatedLocalPath(localDataDir, rawFilePath string) (string, bool) {
	trimmedBase := strings.TrimSpace(localDataDir)
	trimmedRaw := strings.TrimSpace(rawFilePath)
	if trimmedBase == "" || trimmedRaw == "" {
		return "", false
	}

	cleanBase := filepath.Clean(filepath.FromSlash(trimmedBase))
	if !filepath.IsAbs(cleanBase) {
		return "", false
	}

	// Reject any explicit ".." segment before cleaning as defence-in-depth.
	normalizedSlashes := strings.ReplaceAll(trimmedRaw, "\\", "/")
	for _, seg := range strings.Split(normalizedSlashes, "/") {
		if seg == ".." {
			return "", false
		}
	}

	fromSlashTarget := filepath.FromSlash(trimmedRaw)
	if !filepath.IsAbs(fromSlashTarget) {
		return "", false
	}
	cleanTarget := filepath.Clean(fromSlashTarget)

	if !isStrictlyWithinDir(cleanBase, cleanTarget) {
		return "", false
	}
	return cleanTarget, true
}

// OpenLocalFileRange opens a validated local Telegram file directly from the shared
// telegram-data volume and returns a bounded io.ReadCloser for [start, end] inclusive.
func OpenLocalFileRange(localDataDir, rawFilePath string, start, end int64) (io.ReadCloser, error) {
	cleanTarget, ok := ResolveValidatedLocalPath(localDataDir, rawFilePath)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrInvalidLocalFilePath, rawFilePath)
	}
	if start < 0 || end < start {
		return nil, fmt.Errorf("invalid byte range [%d, %d]", start, end)
	}

	f, err := os.Open(cleanTarget)
	if err != nil {
		return nil, err
	}

	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !st.Mode().IsRegular() {
		_ = f.Close()
		return nil, fmt.Errorf("%w: not a regular file", ErrInvalidLocalFilePath)
	}

	// Verify symlinks cannot escape localDataDir when the root directory exists.
	cleanBase := filepath.Clean(filepath.FromSlash(strings.TrimSpace(localDataDir)))
	if realBase, bErr := filepath.EvalSymlinks(cleanBase); bErr == nil {
		realTarget, tErr := filepath.EvalSymlinks(cleanTarget)
		if tErr != nil {
			_ = f.Close()
			return nil, tErr
		}
		if !isStrictlyWithinDir(realBase, realTarget) {
			_ = f.Close()
			return nil, fmt.Errorf("%w: symlink escapes data dir", ErrInvalidLocalFilePath)
		}
	}

	length := end - start + 1
	return &localSectionReadCloser{
		SectionReader: io.NewSectionReader(f, start, length),
		file:          f,
	}, nil
}

func isStrictlyWithinDir(cleanBase, cleanTarget string) bool {
	rel, err := filepath.Rel(cleanBase, cleanTarget)
	if err != nil || rel == "." || rel == ".." || filepath.IsAbs(rel) {
		return false
	}
	if strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}

	basePrefix := cleanBase
	if !strings.HasSuffix(basePrefix, string(filepath.Separator)) {
		basePrefix += string(filepath.Separator)
	}
	if runtime.GOOS == "windows" {
		return strings.HasPrefix(strings.ToLower(cleanTarget), strings.ToLower(basePrefix))
	}
	return strings.HasPrefix(cleanTarget, basePrefix)
}

func looksLikeUnexpectedLocalPath(rawFilePath string) bool {
	trimmed := strings.TrimSpace(rawFilePath)
	if trimmed == "" {
		return false
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return true
		}
	}
	return strings.HasPrefix(normalized, "/") || filepath.IsAbs(filepath.FromSlash(trimmed))
}
