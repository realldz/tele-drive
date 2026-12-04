'use client';

import Modal from '@/components/molecules/modal';
import Button from '@/components/atoms/button';

interface ResetPasswordForm {
  newPassword: string;
  confirmPassword: string;
}

interface ResetPasswordModalProps {
  username: string;
  form: ResetPasswordForm;
  onFormChange: (form: ResetPasswordForm) => void;
  loading: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
  onSubmit: (e: React.FormEvent) => void;
  onClose: () => void;
}

export default function ResetPasswordModal({
  username,
  form,
  onFormChange,
  loading,
  t,
  onSubmit,
  onClose,
}: ResetPasswordModalProps) {
  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t('admin.resetPasswordTitle', { username })}
      size="md"
      variant="admin"
      dismissOnBackdrop={!loading}
    >
      <form onSubmit={onSubmit} className="space-y-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            {t('password.newPassword')}
          </label>
          <input
            type="password"
            value={form.newPassword}
            onChange={(e) => onFormChange({ ...form, newPassword: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring focus:ring-blue-100 outline-none text-sm"
            required
            minLength={6}
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            {t('password.confirmNewPassword')}
          </label>
          <input
            type="password"
            value={form.confirmPassword}
            onChange={(e) => onFormChange({ ...form, confirmPassword: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring focus:ring-blue-100 outline-none text-sm"
            required
            minLength={6}
          />
        </div>
        <div className="flex justify-end gap-2 pt-3 border-t border-gray-100">
          <Button variant="secondary" onClick={onClose} disabled={loading}>
            {t('admin.cancel')}
          </Button>
          <Button
            type="submit"
            loading={loading}
            className="bg-orange-600 hover:bg-orange-700 text-white"
          >
            {loading ? t('password.changing') : t('admin.resetPasswordButton')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
