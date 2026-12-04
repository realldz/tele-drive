'use client';

import { useState } from 'react';
import Modal from '@/components/molecules/modal';
import Button from '@/components/atoms/button';
import { DEFAULT_BOT_RATE_LIMIT_PER_MIN } from '@/lib/constants';
import type { AddTelegramBotPayload } from '@/lib/api';

interface AddTelegramBotModalProps {
  isOpen: boolean;
  loading: boolean;
  onClose: () => void;
  onAdd: (payload: AddTelegramBotPayload) => Promise<void>;
  t: (key: string, params?: Record<string, string | number>) => string;
}

function AddBotForm({ loading, onClose, onAdd, t }: Omit<AddTelegramBotModalProps, 'isOpen'>) {
  const [token, setToken] = useState('');
  const [rateLimitPerMin, setRateLimitPerMin] = useState(String(DEFAULT_BOT_RATE_LIMIT_PER_MIN));
  const [isMain, setIsMain] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) return;
    await onAdd({
      token: trimmed,
      isMain,
      rateLimitPerMin: Math.max(1, Number(rateLimitPerMin) || DEFAULT_BOT_RATE_LIMIT_PER_MIN),
    });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <label className="space-y-1 block">
        <span className="text-sm font-medium text-gray-700">{t('admin.botTokenLabel')} *</span>
        <input
          required
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="123456789:ABCdefGHIjklMNOpqrsTUVwxyz"
          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono"
        />
        <span className="text-xs text-gray-500 block">{t('admin.botTokenHelp')}</span>
      </label>

      <label className="space-y-1 block">
        <span className="text-sm font-medium text-gray-700">{t('admin.botRateLimitPerMin')}</span>
        <input
          type="number"
          min={1}
          max={60}
          value={rateLimitPerMin}
          onChange={(e) => setRateLimitPerMin(e.target.value)}
          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
        />
      </label>

      <label className="flex items-center gap-2.5 rounded-lg border border-gray-200 px-3 py-2.5 cursor-pointer">
        <input
          type="checkbox"
          checked={isMain}
          onChange={(e) => setIsMain(e.target.checked)}
          className="h-4 w-4 rounded border-gray-300"
        />
        <span className="text-sm text-gray-700">{t('admin.botSetAsMain')}</span>
      </label>

      <div className="pt-3 border-t border-gray-100 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose} disabled={loading}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" loading={loading} disabled={!token.trim()}>
          {t('admin.botAddButton')}
        </Button>
      </div>
    </form>
  );
}

export default function AddTelegramBotModal(props: AddTelegramBotModalProps) {
  const { isOpen, loading, onClose, t } = props;
  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('admin.botAddTitle')}
      size="md"
      variant="admin"
      dismissOnBackdrop={!loading}
    >
      <AddBotForm {...props} />
    </Modal>
  );
}
