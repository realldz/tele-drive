import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { useChunkedUpload } from '@/providers/upload/use-chunked-upload';
import type { QueueItem } from '@/providers/upload/upload-types';

vi.mock('@/lib/api', () => ({ api: { post: vi.fn() } }));
vi.mock('@/providers/upload/upload-request-pacer', () => ({
  acquireUploadSlot: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/providers/upload/upload-conflict-gate', () => ({
  runGatedInit: vi.fn((request: () => Promise<unknown>) => request()),
  pauseInitForConflict: vi.fn(),
}));

function makeQueueItem(): QueueItem {
  return {
    id: 'queue-id',
    file: new File(['content'], 'example.txt', { type: 'text/plain' }),
    status: 'uploading',
    progress: 0,
    uploadedBytes: 0,
    totalBytes: 7,
    completedChunks: 0,
    totalChunks: 1,
  };
}

describe('useChunkedUpload', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('keeps the upload pipeline out of the global request overlay when transferBaseUrl is omitted', async () => {
    const item = makeQueueItem();
    vi.mocked(api.post).mockImplementation(async (url) => (
      url === '/transfer/upload/init' ? { data: { id: 'server-id' } } : { data: {} }
    ));

    const { result } = renderHook(() => useChunkedUpload({
      maxChunkSize: 1024,
      concurrency: 1,
      updateItem: vi.fn(),
      queueRef: { current: [item] },
      abortControllersRef: { current: new Map() },
    }));

    await act(async () => result.current(item));

    expect(api.post).toHaveBeenNthCalledWith(
      1,
      '/transfer/upload/init',
      expect.any(Object),
      expect.objectContaining({ skipRequestOverlay: true }),
    );
    expect(api.post).toHaveBeenNthCalledWith(
      2,
      '/transfer/upload/server-id/chunk/0',
      expect.any(Blob),
      expect.objectContaining({ skipRequestOverlay: true }),
    );
    expect(api.post).toHaveBeenNthCalledWith(
      3,
      '/transfer/upload/server-id/complete',
      undefined,
      expect.objectContaining({ skipRequestOverlay: true }),
    );
  });

  it('falls back to relative chunk path on api when transferBaseUrl is null or blank', async () => {
    const item = makeQueueItem();
    vi.mocked(api.post).mockImplementation(async (url) => (
      url === '/transfer/upload/init'
        ? { data: { id: 'server-null-id', transferBaseUrl: null } }
        : { data: {} }
    ));

    const { result } = renderHook(() => useChunkedUpload({
      maxChunkSize: 1024,
      concurrency: 1,
      updateItem: vi.fn(),
      queueRef: { current: [item] },
      abortControllersRef: { current: new Map() },
    }));

    await act(async () => result.current(item));

    expect(api.post).toHaveBeenNthCalledWith(
      2,
      '/transfer/upload/server-null-id/chunk/0',
      expect.any(Blob),
      expect.not.objectContaining({ baseURL: '' }),
    );
  });

  it('routes chunk uploads directly to trimmed transferBaseUrl while keeping init and complete on core', async () => {
    const item = makeQueueItem();
    vi.mocked(api.post).mockImplementation(async (url) => (
      url === '/transfer/upload/init'
        ? { data: { id: 'node-file-id', transferBaseUrl: 'https://sg1.dl.example.com///' } }
        : { data: {} }
    ));

    const { result } = renderHook(() => useChunkedUpload({
      maxChunkSize: 4,
      concurrency: 2,
      updateItem: vi.fn(),
      queueRef: { current: [item] },
      abortControllersRef: { current: new Map() },
    }));

    await act(async () => result.current(item));

    expect(api.post).toHaveBeenCalledTimes(4);
    expect(api.post).toHaveBeenNthCalledWith(
      1,
      '/transfer/upload/init',
      expect.objectContaining({ totalChunks: 2 }),
      expect.objectContaining({ skipRequestOverlay: true }),
    );
    expect(api.post).toHaveBeenCalledWith(
      'https://sg1.dl.example.com/transfer/upload/node-file-id/chunk/0',
      expect.any(Blob),
      expect.objectContaining({ baseURL: '', skipRequestOverlay: true }),
    );
    expect(api.post).toHaveBeenCalledWith(
      'https://sg1.dl.example.com/transfer/upload/node-file-id/chunk/1',
      expect.any(Blob),
      expect.objectContaining({ baseURL: '', skipRequestOverlay: true }),
    );
    expect(api.post).toHaveBeenLastCalledWith(
      '/transfer/upload/node-file-id/complete',
      undefined,
      expect.objectContaining({ skipRequestOverlay: true }),
    );
  });
});
