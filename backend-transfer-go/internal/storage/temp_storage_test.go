package storage

import (
	"slices"
	"testing"
)

func TestTempStorage_ListBufferedKeys_SkipsZip(t *testing.T) {
	ts, err := NewTempStorage(t.TempDir())
	if err != nil {
		t.Fatalf("NewTempStorage: %v", err)
	}

	if err := ts.WriteBytes("buf/file-1.tmp", []byte("abc")); err != nil {
		t.Fatalf("write buf: %v", err)
	}
	if err := ts.WriteBytes("chunk/file-2/0.tmp", []byte("def")); err != nil {
		t.Fatalf("write chunk: %v", err)
	}
	if err := ts.WriteBytes("zip/job-1/part000.zip", []byte("zipdata")); err != nil {
		t.Fatalf("write zip: %v", err)
	}
	if err := ts.WriteBytes(".tg-stage/stage-a1b2c3d4/chunk.part001", []byte("staged")); err != nil {
		t.Fatalf("write .tg-stage: %v", err)
	}

	keys, err := ts.ListBufferedKeys()
	if err != nil {
		t.Fatalf("ListBufferedKeys: %v", err)
	}
	slices.Sort(keys)
	want := []string{"buf/file-1.tmp", "chunk/file-2/0.tmp"}
	if !slices.Equal(keys, want) {
		t.Fatalf("ListBufferedKeys() = %v, want %v", keys, want)
	}
}
