import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import {
  addTelegramBot,
  clearTransferNodeAlerts,
  createTransferNode,
  deleteTelegramBot,
  deleteTransferNode,
  fetchAdminDashboardSummary,
  fetchAdminLogFiles,
  fetchAdminLogs,
  fetchSystemStats,
  fetchTelegramBots,
  fetchTransferNodes,
  forceEvictTransferNode,
  retryTransferNodeBuffers,
  rotateTransferNodeToken,
  setTransferNodeState,
  updateTelegramBot,
  updateTransferNode,
} from '@/lib/api/admin';

vi.mock('@/lib/api/client', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

describe('admin transfer node & telegram bot API layer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls transfer node CRUD and operational endpoints with exact contracts', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [] });
    vi.mocked(api.post).mockResolvedValue({ data: { ok: true } });
    vi.mocked(api.patch).mockResolvedValue({ data: { id: 'node-1' } });
    vi.mocked(api.delete).mockResolvedValue({ data: {} });

    await fetchTransferNodes();
    expect(api.get).toHaveBeenCalledWith('/admin/nodes', undefined);

    await createTransferNode({ name: 'sg-1', publicUrl: 'https://sg1.dl.example.com', weight: 100 });
    expect(api.post).toHaveBeenCalledWith('/admin/nodes', {
      name: 'sg-1',
      publicUrl: 'https://sg1.dl.example.com',
      weight: 100,
    });

    await updateTransferNode('node-1', { weight: 150, logLevel: 'debug' });
    expect(api.patch).toHaveBeenCalledWith('/admin/nodes/node-1', { weight: 150, logLevel: 'debug' });

    await setTransferNodeState('node-1', 'DRAINING');
    expect(api.post).toHaveBeenCalledWith('/admin/nodes/node-1/state', { desiredState: 'DRAINING' });

    await rotateTransferNodeToken('node-1');
    expect(api.post).toHaveBeenCalledWith('/admin/nodes/node-1/rotate-token');

    await forceEvictTransferNode('node-1');
    expect(api.post).toHaveBeenCalledWith('/admin/nodes/node-1/force-evict');

    await retryTransferNodeBuffers('node-1');
    expect(api.post).toHaveBeenCalledWith('/admin/nodes/node-1/retry-buffers');

    await deleteTransferNode('node-1');
    expect(api.delete).toHaveBeenCalledWith('/admin/nodes/node-1');

    await clearTransferNodeAlerts('node-1');
    expect(api.delete).toHaveBeenCalledWith('/admin/nodes/node-1/alerts');

    await fetchAdminDashboardSummary({ skipRequestOverlay: true });
    expect(api.get).toHaveBeenCalledWith('/admin/dashboard', { skipRequestOverlay: true });

    await fetchSystemStats({ skipRequestOverlay: true });
    expect(api.get).toHaveBeenCalledWith('/admin/system-stats', { skipRequestOverlay: true });
  });

  it('calls telegram bot pool endpoints and node-scoped admin log endpoints', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [] });
    vi.mocked(api.post).mockResolvedValue({ data: { id: 'bot-1' } });
    vi.mocked(api.patch).mockResolvedValue({ data: { id: 'bot-1' } });
    vi.mocked(api.delete).mockResolvedValue({ data: {} });

    await fetchTelegramBots();
    expect(api.get).toHaveBeenCalledWith('/admin/telegram-bots', undefined);

    await addTelegramBot({ token: '123:abc', isMain: false, rateLimitPerMin: 18 });
    expect(api.post).toHaveBeenCalledWith('/admin/telegram-bots', {
      token: '123:abc',
      isMain: false,
      rateLimitPerMin: 18,
    });

    await updateTelegramBot('bot-1', { isUploadEnabled: false, rateLimitPerMin: 12 });
    expect(api.patch).toHaveBeenCalledWith('/admin/telegram-bots/bot-1', {
      isUploadEnabled: false,
      rateLimitPerMin: 12,
    });

    await deleteTelegramBot('bot-1');
    expect(api.delete).toHaveBeenCalledWith('/admin/telegram-bots/bot-1');

    await fetchAdminLogFiles();
    expect(api.get).toHaveBeenCalledWith('/admin/logs/files', undefined);

    await fetchAdminLogFiles('node-99');
    expect(api.get).toHaveBeenCalledWith('/admin/logs/files', { params: { nodeId: 'node-99' } });

    vi.mocked(api.get).mockResolvedValueOnce({ data: { file: 'app.log', compressed: false, entries: [] } });
    await fetchAdminLogs({ file: 'app.log', nodeId: 'node-99', limit: 200, newestFirst: true });
    expect(api.get).toHaveBeenLastCalledWith(
      '/admin/logs/read?file=app.log&nodeId=node-99&limit=200&newestFirst=true',
    );
  });
});
