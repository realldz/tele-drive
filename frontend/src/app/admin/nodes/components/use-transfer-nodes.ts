'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import {
  addTelegramBot,
  clearTransferNodeAlerts,
  createTransferNode,
  deleteTelegramBot,
  deleteTransferNode,
  fetchTelegramBots,
  fetchTransferNodes,
  forceEvictTransferNode,
  getApiErrorMessage,
  retryTransferNodeBuffers,
  rotateTransferNodeToken,
  setTransferNodeState,
  updateTelegramBot,
  updateTransferNode,
  type AddTelegramBotPayload,
  type CreateTransferNodePayload,
  type TelegramBotItem,
  type TransferClusterAggregate,
  type TransferNodeDesiredState,
  type TransferNodeItem,
  type TransferNodeProvisionResponse,
  type UpdateTransferNodePayload,
} from '@/lib/api';
import { ADMIN_NODES_POLL_INTERVAL_MS } from '@/lib/constants';

type Translate = (key: string, params?: Record<string, string | number>) => string;

export function useTransferNodes(t: Translate) {
  const [nodes, setNodes] = useState<TransferNodeItem[]>([]);
  const [bots, setBots] = useState<TelegramBotItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);
  const [busyBotId, setBusyBotId] = useState<string | null>(null);
  const [submittingModal, setSubmittingModal] = useState(false);

  const [isAddNodeOpen, setIsAddNodeOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<TransferNodeItem | null>(null);
  const [provisionResult, setProvisionResult] = useState<TransferNodeProvisionResponse | null>(null);
  const [rotateTarget, setRotateTarget] = useState<TransferNodeItem | null>(null);
  const [evictTarget, setEvictTarget] = useState<TransferNodeItem | null>(null);
  const [deleteNodeTarget, setDeleteNodeTarget] = useState<TransferNodeItem | null>(null);

  const [isAddBotOpen, setIsAddBotOpen] = useState(false);
  const [deleteBotTarget, setDeleteBotTarget] = useState<TelegramBotItem | null>(null);

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const opts = silent ? { skipRequestOverlay: true } : undefined;
      const [nodeList, botList] = await Promise.all([
        fetchTransferNodes(opts),
        fetchTelegramBots(opts),
      ]);
      setNodes(nodeList);
      setBots(botList);
      setLastUpdatedAt(new Date());
    } catch (err: unknown) {
      if (!silent) {
        toast.error(getApiErrorMessage(err, t('admin.nodesLoadError')));
      }
    } finally {
      if (!silent) setRefreshing(false);
    }
  }, [t]);

  useEffect(() => {
    void loadAll(false).finally(() => setLoading(false));
  }, [loadAll]);

  useEffect(() => {
    if (loading) return;
    const timer = setInterval(() => {
      void loadAll(true);
    }, ADMIN_NODES_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loading, loadAll]);

  const aggregate = useMemo<TransferClusterAggregate>(() => {
    return nodes.reduce<TransferClusterAggregate>(
      (acc, node) => {
        acc.totalNodes += 1;
        if (node.runtimeState === 'ONLINE') acc.onlineNodes += 1;
        if (node.runtimeState === 'DRAINING' || node.runtimeState === 'DRAINED') acc.drainingNodes += 1;
        if (node.runtimeState === 'OFFLINE') acc.offlineNodes += 1;
        if (node.liveStats) {
          acc.totalActiveUploads += node.liveStats.activeUploads;
          acc.totalActiveDownloads += node.liveStats.activeDownloads;
          acc.totalActiveJobs += node.liveStats.workerPool.activeJobs;
          acc.totalPendingQueue += node.liveStats.workerPool.pendingQueue;
          acc.totalBufferUsedBytes += node.liveStats.storage.bufferUsedBytes;
          acc.totalBufferCapacityBytes += node.liveStats.storage.bufferCapacityBytes;
        }
        return acc;
      },
      {
        totalNodes: 0,
        onlineNodes: 0,
        drainingNodes: 0,
        offlineNodes: 0,
        totalActiveUploads: 0,
        totalActiveDownloads: 0,
        totalActiveJobs: 0,
        totalPendingQueue: 0,
        totalBufferUsedBytes: 0,
        totalBufferCapacityBytes: 0,
      },
    );
  }, [nodes]);

  const handleCreateNode = async (payload: CreateTransferNodePayload) => {
    setSubmittingModal(true);
    try {
      const created = await createTransferNode(payload);
      setIsAddNodeOpen(false);
      setProvisionResult(created);
      toast.success(t('admin.nodeCreateSuccess'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeCreateError')));
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleUpdateNode = async (id: string, payload: UpdateTransferNodePayload) => {
    setSubmittingModal(true);
    try {
      await updateTransferNode(id, payload);
      setEditingNode(null);
      toast.success(t('admin.nodeUpdateSuccess'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeUpdateError')));
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleSetNodeState = async (node: TransferNodeItem, desiredState: TransferNodeDesiredState) => {
    setBusyNodeId(node.id);
    try {
      await setTransferNodeState(node.id, desiredState);
      toast.success(t('admin.nodeStateUpdated', { name: node.name, state: desiredState }));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeStateError')));
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleConfirmRotateToken = async () => {
    if (!rotateTarget) return;
    setSubmittingModal(true);
    try {
      const rotated = await rotateTransferNodeToken(rotateTarget.id);
      setRotateTarget(null);
      setProvisionResult(rotated);
      toast.success(t('admin.nodeTokenRotated'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeTokenRotateError')));
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleRetryBuffers = async (node: TransferNodeItem) => {
    setBusyNodeId(node.id);
    try {
      const res = await retryTransferNodeBuffers(node.id);
      toast.success(t('admin.nodeBuffersRetried', { count: res.retriedCount ?? 0 }));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeBuffersRetryError')));
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleClearNodeAlerts = async (node: TransferNodeItem) => {
    setBusyNodeId(node.id);
    try {
      await clearTransferNodeAlerts(node.id);
      toast.success(t('admin.nodeAlertsCleared'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeAlertsClearError')));
    } finally {
      setBusyNodeId(null);
    }
  };

  const handleConfirmForceEvict = async () => {
    if (!evictTarget) return;
    setSubmittingModal(true);
    try {
      await forceEvictTransferNode(evictTarget.id);
      setEvictTarget(null);
      toast.success(t('admin.nodeEvictSuccess'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeEvictError')));
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleConfirmDeleteNode = async () => {
    if (!deleteNodeTarget) return;
    setSubmittingModal(true);
    try {
      await deleteTransferNode(deleteNodeTarget.id);
      setDeleteNodeTarget(null);
      toast.success(t('admin.nodeDeleteSuccess'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.nodeDeleteError')));
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleAddBot = async (payload: AddTelegramBotPayload) => {
    setSubmittingModal(true);
    try {
      await addTelegramBot(payload);
      setIsAddBotOpen(false);
      toast.success(t('admin.botAddSuccess'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.botAddError')));
    } finally {
      setSubmittingModal(false);
    }
  };

  const handleUpdateBot = async (
    bot: TelegramBotItem,
    payload: { isUploadEnabled?: boolean; rateLimitPerMin?: number },
  ) => {
    setBusyBotId(bot.id);
    try {
      await updateTelegramBot(bot.id, payload);
      toast.success(t('admin.botUpdateSuccess'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.botUpdateError')));
    } finally {
      setBusyBotId(null);
    }
  };

  const handleConfirmDeleteBot = async () => {
    if (!deleteBotTarget) return;
    setSubmittingModal(true);
    try {
      await deleteTelegramBot(deleteBotTarget.id);
      setDeleteBotTarget(null);
      toast.success(t('admin.botDeleteSuccess'));
      await loadAll(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.botDeleteError')));
    } finally {
      setSubmittingModal(false);
    }
  };

  return {
    nodes, bots, aggregate, loading, refreshing, lastUpdatedAt,
    busyNodeId, busyBotId, submittingModal,
    isAddNodeOpen, setIsAddNodeOpen, editingNode, setEditingNode,
    provisionResult, setProvisionResult, rotateTarget, setRotateTarget,
    evictTarget, setEvictTarget, deleteNodeTarget, setDeleteNodeTarget,
    isAddBotOpen, setIsAddBotOpen, deleteBotTarget, setDeleteBotTarget,
    loadAll, handleCreateNode, handleUpdateNode, handleSetNodeState,
    handleConfirmRotateToken, handleRetryBuffers, handleClearNodeAlerts,
    handleConfirmForceEvict, handleConfirmDeleteNode,
    handleAddBot, handleUpdateBot, handleConfirmDeleteBot,
  };
}
