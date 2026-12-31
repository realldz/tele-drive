package telegram

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
)

func (s *LocalUploadStager) stageToRAM(
	ctx context.Context,
	r io.Reader,
	cleanName string,
	declaredSize int64,
	initialCeiling int64,
) (*StagedUpload, error) {
	var remainingReserved int64
	if declaredSize > 0 {
		remainingReserved = declaredSize
		s.inFlightReservedExcess.Add(remainingReserved)
	}
	var ramAccounted int64

	releaseReservation := func() {
		if remainingReserved > 0 {
			s.inFlightReservedExcess.Add(-remainingReserved)
			remainingReserved = 0
		}
	}
	releaseAllRamAccounting := func() {
		releaseReservation()
		if ramAccounted > 0 {
			s.activeRamBytes.Add(-ramAccounted)
			ramAccounted = 0
		}
	}

	subDir, filePath, f, err := createStagedFile(s.ramDir, cleanName)
	if err != nil {
		releaseAllRamAccounting()
		if s.diskDir != "" {
			if s.logger != nil {
				s.logger.Warn("telegram.local_stage.ram_create_fallback_disk", "filename", cleanName, "error", err)
			}
			return s.stageToDisk(ctx, r, cleanName)
		}
		return nil, err
	}

	buf := make([]byte, stageCopyBufSize)
	var written int64

	for {
		if err := ctx.Err(); err != nil {
			_ = f.Close()
			_ = os.RemoveAll(subDir)
			releaseAllRamAccounting()
			return nil, err
		}

		nr, readErr := r.Read(buf)
		if nr > 0 {
			nextTotal := written + int64(nr)
			var spillReason string

			if declaredSize <= 0 {
				dynCeiling := s.dynamicStreamCeiling(initialCeiling, written)
				if nextTotal > dynCeiling {
					spillReason = fmt.Sprintf("exceeded dynamic ram ceiling (%d > %d)", nextTotal, dynCeiling)
				}
			} else if nextTotal > max(initialCeiling, declaredSize) || nextTotal > MaxSingleFileStageRamBytes {
				spillReason = fmt.Sprintf("exceeded declared/max ram ceiling (%d)", nextTotal)
			}

			var writeErr error
			if spillReason == "" && s.ramWriteHook != nil {
				writeErr = s.ramWriteHook(nextTotal)
			}
			if spillReason == "" && writeErr == nil {
				nw, wErr := f.Write(buf[:nr])
				if wErr != nil {
					writeErr = wErr
				} else if nw != nr {
					writeErr = io.ErrShortWrite
				}
			}
			if writeErr != nil {
				spillReason = fmt.Sprintf("ram write error: %v", writeErr)
			}

			if spillReason != "" {
				if s.diskDir == "" {
					_ = f.Close()
					_ = os.RemoveAll(subDir)
					releaseAllRamAccounting()
					return nil, fmt.Errorf("local stage ram failed (%s) and no disk tier configured", spillReason)
				}
				return s.spilloverToDisk(
					ctx, f, subDir, written, releaseAllRamAccounting,
					buf[:nr], r, readErr, cleanName, declaredSize, spillReason,
				)
			}

			n64 := int64(nr)
			written = nextTotal
			s.activeRamBytes.Add(n64)
			ramAccounted += n64
			if remainingReserved > 0 {
				consume := min(n64, remainingReserved)
				s.inFlightReservedExcess.Add(-consume)
				remainingReserved -= consume
			}
		}

		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			_ = f.Close()
			_ = os.RemoveAll(subDir)
			releaseAllRamAccounting()
			return nil, readErr
		}
	}

	releaseReservation()
	if err := f.Close(); err != nil {
		_ = os.RemoveAll(subDir)
		releaseAllRamAccounting()
		return nil, err
	}

	finalBytes := ramAccounted
	if s.logger != nil {
		s.logger.Debug("telegram.local_stage.staged", "tier", StageTierRAM, "filename", cleanName, "size", written)
	}
	return &StagedUpload{
		Path:   filePath,
		Size:   written,
		Tier:   StageTierRAM,
		subDir: subDir,
		onCleanup: func() {
			if finalBytes > 0 {
				s.activeRamBytes.Add(-finalBytes)
			}
		},
	}, nil
}

func (s *LocalUploadStager) spilloverToDisk(
	ctx context.Context,
	ramFile *os.File,
	ramSubDir string,
	ramValidBytes int64,
	releaseRamAccounting func(),
	pendingChunk []byte,
	r io.Reader,
	pendingReadErr error,
	cleanName string,
	declaredSize int64,
	reason string,
) (*StagedUpload, error) {
	if s.logger != nil {
		s.logger.Warn("telegram.local_stage.ram_spillover_to_disk",
			"filename", cleanName,
			"declaredSize", declaredSize,
			"ramBytesBeforeSpill", ramValidBytes,
			"reason", reason,
		)
	}

	cleanupRAM := func() {
		_ = ramFile.Close()
		_ = os.RemoveAll(ramSubDir)
		releaseRamAccounting()
	}

	diskSubDir, diskFilePath, diskFile, err := createStagedFile(s.diskDir, cleanName)
	if err != nil {
		cleanupRAM()
		return nil, err
	}

	failDisk := func(cause error) (*StagedUpload, error) {
		_ = diskFile.Close()
		_ = os.RemoveAll(diskSubDir)
		return nil, cause
	}

	if ramValidBytes > 0 {
		if _, err := ramFile.Seek(0, io.SeekStart); err != nil {
			cleanupRAM()
			return failDisk(err)
		}
		if _, err := io.CopyN(diskFile, ramFile, ramValidBytes); err != nil {
			cleanupRAM()
			return failDisk(err)
		}
	}

	// Remove the RAM file and free RAM accounting immediately before draining remaining stream.
	cleanupRAM()

	totalWritten := ramValidBytes
	if len(pendingChunk) > 0 {
		nw, wErr := diskFile.Write(pendingChunk)
		if wErr != nil {
			return failDisk(wErr)
		}
		if nw != len(pendingChunk) {
			return failDisk(io.ErrShortWrite)
		}
		totalWritten += int64(nw)
	}

	if pendingReadErr != nil {
		if !errors.Is(pendingReadErr, io.EOF) {
			return failDisk(pendingReadErr)
		}
	} else {
		restWritten, copyErr := copyWithContext(ctx, diskFile, r)
		if copyErr != nil {
			return failDisk(copyErr)
		}
		totalWritten += restWritten
	}

	if err := diskFile.Close(); err != nil {
		_ = os.RemoveAll(diskSubDir)
		return nil, err
	}

	return &StagedUpload{
		Path:   diskFilePath,
		Size:   totalWritten,
		Tier:   StageTierDisk,
		subDir: diskSubDir,
	}, nil
}

func copyWithContext(ctx context.Context, dst io.Writer, src io.Reader) (int64, error) {
	buf := make([]byte, stageCopyBufSize)
	var written int64
	for {
		if err := ctx.Err(); err != nil {
			return written, err
		}
		nr, rErr := src.Read(buf)
		if nr > 0 {
			nw, wErr := dst.Write(buf[:nr])
			written += int64(nw)
			if wErr != nil {
				return written, wErr
			}
			if nw != nr {
				return written, io.ErrShortWrite
			}
		}
		if rErr != nil {
			if errors.Is(rErr, io.EOF) {
				return written, nil
			}
			return written, rErr
		}
	}
}
