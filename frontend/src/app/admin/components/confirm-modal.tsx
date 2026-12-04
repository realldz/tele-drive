'use client';

import SharedConfirmModal from '@/components/molecules/confirm-modal';

interface ConfirmModalProps {
  title: string;
  message: string;
  loading: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
  onConfirm: () => void;
  onClose: () => void;
}

export default function ConfirmModal({
  title,
  message,
  loading,
  t,
  onConfirm,
  onClose,
}: ConfirmModalProps) {
  return (
    <SharedConfirmModal
      isOpen
      onClose={onClose}
      title={title}
      message={message}
      confirmLabel={t('admin.delete')}
      cancelLabel={t('common.cancel')}
      variant="danger"
      loading={loading}
      onConfirm={onConfirm}
    />
  );
}
