'use client';

import {
  KeyRound,
  Logs,
  Pause,
  Play,
  RefreshCw,
  Settings2,
  ShieldOff,
  Trash2,
  Wind,
} from 'lucide-react';
import Button from '@/components/atoms/button';
import { useAppNavigate } from '@/hooks/use-app-navigate';
import type { TransferNodeDesiredState, TransferNodeItem } from '@/lib/api';

interface TransferNodeCardActionsProps {
  node: TransferNodeItem;
  busy: boolean;
  onSetState: (node: TransferNodeItem, desiredState: TransferNodeDesiredState) => void;
  onEdit: (node: TransferNodeItem) => void;
  onRotateToken: (node: TransferNodeItem) => void;
  onRetryBuffers: (node: TransferNodeItem) => void;
  onForceEvict: (node: TransferNodeItem) => void;
  onDelete: (node: TransferNodeItem) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export default function TransferNodeCardActions({
  node,
  busy,
  onSetState,
  onEdit,
  onRotateToken,
  onRetryBuffers,
  onForceEvict,
  onDelete,
  t,
}: TransferNodeCardActionsProps) {
  const navigate = useAppNavigate();
  const isDraining = node.desiredState === 'DRAINING';
  const isPaused = node.desiredState === 'PAUSED';

  return (
    <div className="pt-3 border-t border-gray-100 flex flex-wrap items-center gap-2">
      {isDraining ? (
        <Button
          size="sm"
          variant="success"
          disabled={busy}
          leftIcon={<Play size={14} />}
          onClick={() => onSetState(node, 'ACTIVE')}
        >
          {t('admin.nodeActionResume')}
        </Button>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          leftIcon={<Wind size={14} />}
          onClick={() => onSetState(node, 'DRAINING')}
        >
          {t('admin.nodeActionDrain')}
        </Button>
      )}

      {isPaused ? (
        <Button
          size="sm"
          variant="success"
          disabled={busy}
          leftIcon={<Play size={14} />}
          onClick={() => onSetState(node, 'ACTIVE')}
        >
          {t('admin.nodeActionResume')}
        </Button>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={busy || isDraining}
          leftIcon={<Pause size={14} />}
          onClick={() => onSetState(node, 'PAUSED')}
        >
          {t('admin.nodeActionPause')}
        </Button>
      )}

      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        leftIcon={<Settings2 size={14} />}
        onClick={() => onEdit(node)}
      >
        {t('admin.nodeActionEditConfig')}
      </Button>

      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        leftIcon={<Logs size={14} />}
        onClick={() => navigate.push(`/admin/logs?nodeId=${encodeURIComponent(node.id)}`)}
      >
        {t('admin.nodeActionViewLogs')}
      </Button>

      {!node.isBootstrap && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          leftIcon={<KeyRound size={14} />}
          onClick={() => onRotateToken(node)}
        >
          {t('admin.nodeActionRotateToken')}
        </Button>
      )}

      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        leftIcon={<RefreshCw size={14} />}
        onClick={() => onRetryBuffers(node)}
      >
        {t('admin.nodeActionRetryBuffers')}
      </Button>

      <Button
        size="sm"
        variant="secondary"
        disabled={busy}
        leftIcon={<ShieldOff size={14} className="text-amber-600" />}
        onClick={() => onForceEvict(node)}
        className="text-amber-700 bg-amber-50 hover:bg-amber-100"
      >
        {t('admin.nodeActionForceEvict')}
      </Button>

      <Button
        size="sm"
        variant="secondary"
        disabled={busy || node.isBootstrap}
        title={node.isBootstrap ? t('admin.nodeDeleteBootstrapDisabled') : undefined}
        leftIcon={<Trash2 size={14} />}
        onClick={() => onDelete(node)}
        className="border border-red-200 bg-red-50 text-red-600 hover:bg-red-100 disabled:opacity-40"
      >
        {t('admin.delete')}
      </Button>
    </div>
  );
}
