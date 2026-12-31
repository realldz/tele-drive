package storage

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type TempStorage struct {
	baseDir string
}

func NewTempStorage(baseDir string) (*TempStorage, error) {
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return nil, err
	}
	// Defeat restrictive process umasks so UID 101 telegram-bot-api can traverse
	// /data/upload-buffer/.tg-stage when disk-tier file:// staging is active.
	_ = os.Chmod(baseDir, 0o755)
	return &TempStorage{baseDir: baseDir}, nil
}

// safeJoin resolves key relative to baseDir and rejects any path that would
// escape outside baseDir (path traversal guard).
func (s *TempStorage) safeJoin(key string) (string, error) {
	resolved := filepath.Join(s.baseDir, filepath.Clean("/"+key))
	if !strings.HasPrefix(resolved, filepath.Clean(s.baseDir)+string(filepath.Separator)) &&
		resolved != filepath.Clean(s.baseDir) {
		return "", fmt.Errorf("storage: key %q escapes base directory", key)
	}
	return resolved, nil
}

func (s *TempStorage) Write(key string, data io.Reader) (int64, error) {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return 0, err
	}
	if err := os.MkdirAll(filepath.Dir(filePath), 0755); err != nil {
		return 0, err
	}

	file, err := os.Create(filePath)
	if err != nil {
		return 0, err
	}
	defer file.Close()

	return io.Copy(file, data)
}

func (s *TempStorage) WriteWithTimeout(ctx context.Context, key string, data io.Reader) (int64, error) {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return 0, err
	}
	if err := os.MkdirAll(filepath.Dir(filePath), 0755); err != nil {
		return 0, err
	}
	file, err := os.Create(filePath)
	if err != nil {
		return 0, err
	}
	defer file.Close()

	ctxReader := &contextReader{ctx: ctx, r: data}
	return io.Copy(file, ctxReader)
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr *contextReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	return cr.r.Read(p)
}

func (s *TempStorage) WriteBytes(key string, data []byte) error {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(filePath), 0755); err != nil {
		return err
	}
	return os.WriteFile(filePath, data, 0644)
}

// Create opens a writable file for the given key, creating parent dirs.
// The caller is responsible for closing the returned file.
func (s *TempStorage) Create(key string) (*os.File, error) {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(filePath), 0755); err != nil {
		return nil, err
	}
	return os.Create(filePath)
}

func (s *TempStorage) Read(key string) (io.ReadCloser, error) {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return nil, err
	}
	return os.Open(filePath)
}

func (s *TempStorage) ReadRange(key string, offset, length int64) (io.ReadCloser, error) {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}

	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		file.Close()
		return nil, err
	}

	return &limitReadCloser{
		r: io.LimitReader(file, length),
		c: file,
	}, nil
}

type limitReadCloser struct {
	r io.Reader
	c io.Closer
}

func (l *limitReadCloser) Read(p []byte) (n int, err error) {
	return l.r.Read(p)
}

func (l *limitReadCloser) Close() error {
	return l.c.Close()
}

func (s *TempStorage) Delete(key string) error {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return err
	}
	err = os.Remove(filePath)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (s *TempStorage) Exists(key string) bool {
	filePath, err := s.safeJoin(key)
	if err != nil {
		return false
	}
	_, err = os.Stat(filePath)
	return err == nil
}

// ListBufferedKeys returns slash-normalized relative keys for all buffered upload
// files and chunks on local disk, skipping internal workspace directories (zip/
// archive parts and .tg-stage/ active local Bot API file:// staging).
// Sent in NodeHello so Core can reconcile orphaned vs pending buffered uploads.
func (s *TempStorage) ListBufferedKeys() ([]string, error) {
	cleanBase := filepath.Clean(s.baseDir)
	keys := make([]string, 0)

	err := filepath.WalkDir(cleanBase, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if path == cleanBase {
			return nil
		}
		rel, rErr := filepath.Rel(cleanBase, path)
		if rErr != nil {
			return nil
		}
		norm := filepath.ToSlash(rel)
		if d.IsDir() {
			if norm == "zip" || strings.HasPrefix(norm, "zip/") ||
				norm == ".tg-stage" || strings.HasPrefix(norm, ".tg-stage/") {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(norm, "zip/") || strings.HasPrefix(norm, ".tg-stage/") {
			return nil
		}
		if d.Type().IsRegular() {
			keys = append(keys, norm)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("list buffered keys: %w", err)
	}
	return keys, nil
}

func (s *TempStorage) GetUsedBytes() (int64, error) {
	return s.getDirSize(s.baseDir)
}

func (s *TempStorage) getDirSize(dirPath string) (int64, error) {
	var size int64
	err := filepath.Walk(dirPath, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if !info.IsDir() {
			size += info.Size()
		}
		return nil
	})
	if err != nil {
		return 0, fmt.Errorf("failed to traverse directory: %w", err)
	}
	return size, nil
}

// HasCapacity checks whether temp storage has room for a new file.
func (s *TempStorage) HasCapacity(maxDiskMb int64) bool {
	usedBytes, err := s.GetUsedBytes()
	if err != nil {
		return false
	}
	maxBytes := maxDiskMb * 1024 * 1024
	threshold := int64(float64(maxBytes) * 0.8)
	return usedBytes < threshold
}
