'use client';

import { Loader2, Plus, RefreshCw, Server } from 'lucide-react';
import Button from '@/components/atoms/button';
import ConfirmModal from '@/components/molecules/confirm-modal';
import { useI18n } from '@/providers/i18n-context';
import { useTransferNodes } from '@/app/admin/nodes/components/use-transfer-nodes';
import ClusterSummaryStrip from '@/app/admin/nodes/components/cluster-summary-strip';
import TransferNodeCard from '@/app/admin/nodes/components/transfer-node-card';
import TransferNodeFormModal from '@/app/admin/nodes/components/transfer-node-form-modal';
import NodeDeploySnippetModal from '@/app/admin/nodes/components/node-deploy-snippet-modal';
import TelegramBotPoolPanel from '@/app/admin/nodes/components/telegram-bot-pool-panel';
import AddTelegramBotModal from '@/app/admin/nodes/components/add-telegram-bot-modal';

export default function AdminTransferNodesPage() {
  const { t } = useI18n();
  const state = useTransferNodes(t);

  if (state.loading) {
    return <Loader2 className="animate-spin text-blue-500 mx-auto mt-8" size={24} />;
  }

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">{t('admin.nodes')}</h1>
          <p className="text-sm text-gray-500 mt-1">{t('admin.nodesDescription')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex items-center gap-2 text-xs text-gray-500">
            <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
            <span>
              {state.lastUpdatedAt
                ? t('admin.lastUpdatedAt', { time: state.lastUpdatedAt.toLocaleTimeString() })
                : t('admin.liveAutoRefresh')}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            loading={state.refreshing}
            leftIcon={<RefreshCw size={15} />}
            onClick={() => void state.loadAll(false)}
          >
            {t('admin.logsRefresh')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            leftIcon={<Plus size={16} />}
            onClick={() => state.setIsAddNodeOpen(true)}
          >
            {t('admin.nodeAddTitle')}
          </Button>
        </div>
      </div>

      <ClusterSummaryStrip aggregate={state.aggregate} t={t} />

      {state.nodes.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-10 text-center space-y-3">
          <Server size={36} className="mx-auto text-gray-300" />
          <h2 className="text-lg font-semibold text-gray-800">{t('admin.nodesEmptyTitle')}</h2>
          <p className="text-sm text-gray-500 max-w-md mx-auto">{t('admin.nodesEmptyDescription')}</p>
          <div className="pt-2">
            <Button leftIcon={<Plus size={16} />} onClick={() => state.setIsAddNodeOpen(true)}>
              {t('admin.nodeAddTitle')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {state.nodes.map((node) => (
            <TransferNodeCard
              key={node.id}
              node={node}
              busy={state.busyNodeId === node.id}
              onSetState={(n, desired) => void state.handleSetNodeState(n, desired)}
              onEdit={(n) => state.setEditingNode(n)}
              onRotateToken={(n) => state.setRotateTarget(n)}
              onRetryBuffers={(n) => void state.handleRetryBuffers(n)}
              onClearAlerts={(n) => void state.handleClearNodeAlerts(n)}
              onForceEvict={(n) => state.setEvictTarget(n)}
              onDelete={(n) => state.setDeleteNodeTarget(n)}
              t={t}
            />
          ))}
        </div>
      )}

      <TelegramBotPoolPanel
        bots={state.bots}
        busyBotId={state.busyBotId}
        onOpenAddModal={() => state.setIsAddBotOpen(true)}
        onUpdateBot={state.handleUpdateBot}
        onDeleteBot={(bot) => state.setDeleteBotTarget(bot)}
        t={t}
      />

      <TransferNodeFormModal
        isOpen={state.isAddNodeOpen || Boolean(state.editingNode)}
        editingNode={state.editingNode}
        loading={state.submittingModal}
        onClose={() => {
          state.setIsAddNodeOpen(false);
          state.setEditingNode(null);
        }}
        onCreate={state.handleCreateNode}
        onUpdate={state.handleUpdateNode}
        t={t}
      />

      <NodeDeploySnippetModal
        provision={state.provisionResult}
        onClose={() => state.setProvisionResult(null)}
        t={t}
      />

      <AddTelegramBotModal
        isOpen={state.isAddBotOpen}
        loading={state.submittingModal}
        onClose={() => state.setIsAddBotOpen(false)}
        onAdd={state.handleAddBot}
        t={t}
      />

      <ConfirmModal
        isOpen={Boolean(state.rotateTarget)}
        onClose={() => state.setRotateTarget(null)}
        title={t('admin.nodeActionRotateToken')}
        message={
          state.rotateTarget
            ? t('admin.nodeConfirmRotateToken', { name: state.rotateTarget.name })
            : undefined
        }
        variant="warning"
        confirmLabel={t('admin.nodeActionRotateToken')}
        cancelLabel={t('common.cancel')}
        loading={state.submittingModal}
        onConfirm={() => void state.handleConfirmRotateToken()}
      />

      <ConfirmModal
        isOpen={Boolean(state.evictTarget)}
        onClose={() => state.setEvictTarget(null)}
        title={t('admin.nodeActionForceEvict')}
        message={
          state.evictTarget
            ? t('admin.nodeConfirmForceEvict', {
                name: state.evictTarget.name,
                count: state.evictTarget.bufferedFilesCount,
              })
            : undefined
        }
        variant="danger"
        confirmLabel={t('admin.nodeActionForceEvict')}
        cancelLabel={t('common.cancel')}
        loading={state.submittingModal}
        onConfirm={() => void state.handleConfirmForceEvict()}
      />

      <ConfirmModal
        isOpen={Boolean(state.deleteNodeTarget)}
        onClose={() => state.setDeleteNodeTarget(null)}
        title={t('admin.nodeDeleteTitle')}
        message={
          state.deleteNodeTarget
            ? t('admin.nodeConfirmDelete', { name: state.deleteNodeTarget.name })
            : undefined
        }
        variant="danger"
        confirmLabel={t('admin.delete')}
        cancelLabel={t('common.cancel')}
        loading={state.submittingModal}
        onConfirm={() => void state.handleConfirmDeleteNode()}
      />

      <ConfirmModal
        isOpen={Boolean(state.deleteBotTarget)}
        onClose={() => state.setDeleteBotTarget(null)}
        title={t('admin.botDeleteTitle')}
        message={
          state.deleteBotTarget
            ? t('admin.botConfirmDelete', { username: state.deleteBotTarget.username })
            : undefined
        }
        variant="danger"
        confirmLabel={t('admin.delete')}
        cancelLabel={t('common.cancel')}
        loading={state.submittingModal}
        onConfirm={() => void state.handleConfirmDeleteBot()}
      />
    </div>
  );
}
