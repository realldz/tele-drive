'use client';

import Modal from '@/components/molecules/modal';
import Button from '@/components/atoms/button';
import type { UserRole } from '@/lib/types';

interface EditUserForm {
  quotaGB: number | string;
  bandwidthLimitGB: number | string;
  email: string;
  role: string;
}

interface EditUserModalProps {
  user: { id: string; username: string; email?: string | null; role: UserRole };
  currentUserId: string | undefined;
  form: EditUserForm;
  onFormChange: (form: EditUserForm) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
  onSubmit: (e: React.FormEvent) => void;
  onClose: () => void;
}

export default function EditUserModal({
  user,
  currentUserId,
  form,
  onFormChange,
  t,
  onSubmit,
  onClose,
}: EditUserModalProps) {
  const isSelf = currentUserId === user.id;

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t('admin.editUser', { username: user.username })}
      size="md"
      variant="admin"
    >
      <form onSubmit={onSubmit} className="space-y-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">{t('admin.roleLabel')}</label>
          <select
            value={form.role}
            onChange={(e) => onFormChange({ ...form, role: e.target.value })}
            disabled={isSelf}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring focus:ring-blue-100 outline-none disabled:bg-gray-100 bg-white text-sm"
          >
            <option value="USER">{t('admin.userRole')}</option>
            <option value="ADMIN">{t('admin.adminRole')}</option>
          </select>
          {isSelf && <p className="text-xs text-orange-500 mt-1">{t('admin.cannotDemoteSelf')}</p>}
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1" htmlFor="admin-user-email">
            {t('admin.email')}
          </label>
          <input
            id="admin-user-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            value={form.email}
            onChange={(e) => onFormChange({ ...form, email: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring focus:ring-blue-100 outline-none text-sm"
            placeholder={t('admin.emailPlaceholder')}
            maxLength={254}
          />
          <p className="text-xs text-gray-500 mt-1">{t('admin.clearEmail')}</p>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">{t('admin.maxQuota')}</label>
          <input
            type="number"
            min="0"
            step="0.1"
            value={form.quotaGB}
            onChange={(e) => onFormChange({ ...form, quotaGB: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring focus:ring-blue-100 outline-none text-sm"
            required
          />
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">{t('admin.bandwidthLimit')}</label>
          <input
            type="number"
            min="0"
            step="0.1"
            value={form.bandwidthLimitGB}
            onChange={(e) => onFormChange({ ...form, bandwidthLimitGB: e.target.value })}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring focus:ring-blue-100 outline-none text-sm"
            placeholder={t('admin.bandwidthNoLimit')}
          />
          <p className="text-xs text-gray-500 mt-1">{t('admin.zeroNoLimit')}</p>
        </div>

        <div className="flex justify-end gap-2 pt-3 border-t border-gray-100">
          <Button variant="secondary" onClick={onClose}>
            {t('admin.cancel')}
          </Button>
          <Button type="submit" variant="primary">
            {t('admin.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
