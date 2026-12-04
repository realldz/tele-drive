'use client';

import { useState } from 'react';
import Modal from '@/components/molecules/modal';
import Button from '@/components/atoms/button';
import { DEFAULT_NODE_WEIGHT, NODE_LOG_LEVELS } from '@/lib/constants';
import type {
  CreateTransferNodePayload,
  TransferNodeItem,
  UpdateTransferNodePayload,
} from '@/lib/api';

interface TransferNodeFormModalProps {
  isOpen: boolean;
  editingNode: TransferNodeItem | null;
  loading: boolean;
  onClose: () => void;
  onCreate: (payload: CreateTransferNodePayload) => Promise<void>;
  onUpdate: (id: string, payload: UpdateTransferNodePayload) => Promise<void>;
  t: (key: string, params?: Record<string, string | number>) => string;
}

function NodeFormBody({
  editingNode,
  loading,
  onClose,
  onCreate,
  onUpdate,
  t,
}: Omit<TransferNodeFormModalProps, 'isOpen'>) {
  const [name, setName] = useState(editingNode?.name ?? '');
  const [publicUrl, setPublicUrl] = useState(editingNode?.publicUrl ?? '');
  const [region, setRegion] = useState(editingNode?.region ?? '');
  const [weight, setWeight] = useState(String(editingNode?.weight ?? DEFAULT_NODE_WEIGHT));
  const [workerPoolSize, setWorkerPoolSize] = useState(
    editingNode?.workerPoolSize != null ? String(editingNode.workerPoolSize) : '',
  );
  const [maxBufferDiskMb, setMaxBufferDiskMb] = useState(
    editingNode?.maxBufferDiskMb != null ? String(editingNode.maxBufferDiskMb) : '',
  );
  const [logLevel, setLogLevel] = useState(editingNode?.logLevel ?? '');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;

    const parsedWeight = Math.max(1, Number(weight) || DEFAULT_NODE_WEIGHT);
    const parsedPool = workerPoolSize.trim() ? Math.max(1, Number(workerPoolSize)) : null;
    const parsedDisk = maxBufferDiskMb.trim() ? Math.max(64, Number(maxBufferDiskMb)) : null;

    const payload = {
      name: trimmedName,
      publicUrl: publicUrl.trim() ? publicUrl.trim().replace(/\/+$/, '') : null,
      region: region.trim() ? region.trim() : null,
      weight: parsedWeight,
      workerPoolSize: parsedPool,
      maxBufferDiskMb: parsedDisk,
      logLevel: logLevel || null,
    };

    if (editingNode) {
      await onUpdate(editingNode.id, payload);
    } else {
      await onCreate(payload);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="space-y-1 block sm:col-span-2">
          <span className="text-sm font-medium text-gray-700">{t('admin.nodeFormName')} *</span>
          <input
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('admin.nodeFormNamePlaceholder')}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
          />
        </label>

        <label className="space-y-1 block sm:col-span-2">
          <span className="text-sm font-medium text-gray-700">{t('admin.nodeFormPublicUrl')}</span>
          <input
            value={publicUrl}
            onChange={(e) => setPublicUrl(e.target.value)}
            placeholder="https://sg1.dl.example.com"
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono"
          />
          <span className="text-xs text-gray-500 block">{t('admin.nodeFormPublicUrlHelp')}</span>
        </label>

        <label className="space-y-1 block">
          <span className="text-sm font-medium text-gray-700">{t('admin.nodeRegion')}</span>
          <input
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            placeholder="SG / EU / US"
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
          />
        </label>

        <label className="space-y-1 block">
          <span className="text-sm font-medium text-gray-700">{t('admin.nodeWeight')}</span>
          <input
            type="number"
            min={1}
            max={1000}
            value={weight}
            onChange={(e) => setWeight(e.target.value)}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
          />
        </label>

        <label className="space-y-1 block">
          <span className="text-sm font-medium text-gray-700">{t('admin.nodeFormWorkerPoolSize')}</span>
          <input
            type="number"
            min={1}
            max={256}
            value={workerPoolSize}
            onChange={(e) => setWorkerPoolSize(e.target.value)}
            placeholder={t('admin.nodesSystemDefault')}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
          />
        </label>

        <label className="space-y-1 block">
          <span className="text-sm font-medium text-gray-700">{t('admin.nodeFormMaxBufferDiskMb')}</span>
          <input
            type="number"
            min={64}
            value={maxBufferDiskMb}
            onChange={(e) => setMaxBufferDiskMb(e.target.value)}
            placeholder={t('admin.nodesSystemDefault')}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
          />
        </label>

        <label className="space-y-1 block sm:col-span-2">
          <span className="text-sm font-medium text-gray-700">{t('admin.nodeFormLogLevel')}</span>
          <select
            value={logLevel}
            onChange={(e) => setLogLevel(e.target.value)}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
          >
            <option value="">{t('admin.nodesSystemDefault')}</option>
            {NODE_LOG_LEVELS.map((lvl) => (
              <option key={lvl} value={lvl}>
                {lvl}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="pt-4 border-t border-gray-100 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose} disabled={loading}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" loading={loading} disabled={!name.trim()}>
          {editingNode ? t('admin.save') : t('admin.nodeCreateButton')}
        </Button>
      </div>
    </form>
  );
}

export default function TransferNodeFormModal(props: TransferNodeFormModalProps) {
  const { isOpen, editingNode, loading, onClose, t } = props;
  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={editingNode ? t('admin.nodeEditTitle', { name: editingNode.name }) : t('admin.nodeAddTitle')}
      size="lg"
      variant="admin"
      dismissOnBackdrop={!loading}
    >
      <NodeFormBody key={editingNode?.id ?? 'create'} {...props} />
    </Modal>
  );
}
