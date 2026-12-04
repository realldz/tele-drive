'use client';

import { AlertCircle, FileSearch, Loader2, RefreshCw, Search } from 'lucide-react';
import Button from '@/components/atoms/button';
import { LOCALE_DATE_MAP } from '@/providers/i18n-context';
import { formatBytes } from '@/lib/api';
import type { AdminUser } from '@/lib/types';

interface UserManagementProps {
  users: AdminUser[];
  currentUserId: string | undefined;
  locale: string;
  t: (key: string, params?: Record<string, string | number>) => string;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  usersHasMore: boolean;
  onLoadMoreUsers: () => void;
  userSearch: string;
  onUserSearch: (v: string) => void;
  onSelectUser: (user: AdminUser) => void;
  onEditUser: (user: AdminUser) => void;
  onResetPassword: (user: AdminUser) => void;
  onDeleteUser: (id: string, username: string) => void;
  onRetry: () => void;
}

export default function UserManagement({
  users,
  currentUserId,
  locale,
  t,
  loading,
  loadingMore,
  error,
  usersHasMore,
  onLoadMoreUsers,
  userSearch,
  onUserSearch,
  onSelectUser,
  onEditUser,
  onResetPassword,
  onDeleteUser,
  onRetry,
}: UserManagementProps) {
  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">{t('admin.userList')}</h1>
          <p className="text-sm text-gray-500 mt-1">{t('admin.usersDescription')}</p>
        </div>

        <Button
          variant="outline"
          size="sm"
          loading={loading}
          leftIcon={<RefreshCw size={15} />}
          onClick={onRetry}
        >
          {t('admin.logsRefresh')}
        </Button>
      </div>

      <div className="relative max-w-md">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
        <input
          type="text"
          placeholder={t('admin.searchUsers')}
          value={userSearch}
          onChange={(e) => onUserSearch(e.target.value)}
          className="w-full pl-9 pr-4 py-2 bg-white border border-gray-200 rounded-xl outline-none focus:ring focus:ring-blue-100 text-sm shadow-sm"
        />
      </div>

      {error ? (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-8 text-center">
          <AlertCircle className="text-red-500 mx-auto mb-3" size={48} />
          <p className="text-gray-600 mb-4">{error}</p>
          <Button onClick={onRetry} leftIcon={<RefreshCw size={16} />}>
            {t('actions.retry')}
          </Button>
        </div>
      ) : (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-200 overflow-hidden overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[820px]">
            <thead>
              <tr className="bg-gray-50 text-gray-600 text-sm">
                <th className="p-4 font-medium border-b border-gray-200">{t('admin.account')}</th>
                <th className="p-4 font-medium border-b border-gray-200">{t('admin.role')}</th>
                <th className="p-4 font-medium border-b border-gray-200">{t('admin.usedQuota')}</th>
                <th className="p-4 font-medium border-b border-gray-200">{t('admin.bandwidthToday')}</th>
                <th className="p-4 font-medium border-b border-gray-200">{t('admin.createdDate')}</th>
                <th className="p-4 font-medium border-b border-gray-200 text-right">{t('admin.options')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {users.map((u) => {
                const quotaNum = Number(u.quota);
                const quotaPct = quotaNum > 0
                  ? Math.min(100, Math.round((Number(u.usedSpace) / quotaNum) * 100))
                  : 0;
                const bwLimitNum = u.dailyBandwidthLimit ? Number(u.dailyBandwidthLimit) : 0;
                const bwPct = bwLimitNum > 0
                  ? Math.min(100, Math.round((Number(u.dailyBandwidthUsed) / bwLimitNum) * 100))
                  : 0;

                return (
                  <tr key={u.id} className="hover:bg-gray-50">
                    <td className="p-4">
                      <div className="font-medium text-gray-800">{u.username}</div>
                      <div className="text-xs text-gray-500 mt-0.5">
                        {u.email || t('admin.noEmail')}
                      </div>
                    </td>
                    <td className="p-4 text-sm">
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                          u.role === 'ADMIN' ? 'bg-purple-100 text-purple-700' : 'bg-gray-100 text-gray-700'
                        }`}
                      >
                        {u.role}
                      </span>
                    </td>
                    <td className="p-4 text-sm">
                      <div className="w-36 bg-gray-200 rounded-full h-1.5 mb-1 overflow-hidden">
                        <div
                          className={`h-1.5 rounded-full ${
                            quotaPct >= 85 ? 'bg-red-500' : quotaPct >= 65 ? 'bg-amber-500' : 'bg-blue-500'
                          }`}
                          style={{ width: `${quotaPct}%` }}
                        />
                      </div>
                      <span className="text-gray-500 text-xs">
                        {formatBytes(u.usedSpace)} / {formatBytes(u.quota)}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-600">
                      {bwLimitNum > 0 && (
                        <div className="w-32 bg-gray-200 rounded-full h-1.5 mb-1 overflow-hidden">
                          <div
                            className={`h-1.5 rounded-full ${bwPct >= 85 ? 'bg-red-500' : 'bg-emerald-500'}`}
                            style={{ width: `${bwPct}%` }}
                          />
                        </div>
                      )}
                      <span className="text-xs text-gray-600">
                        {formatBytes(u.dailyBandwidthUsed)} /{' '}
                        {u.dailyBandwidthLimit === null
                          ? t('admin.noLimit')
                          : formatBytes(u.dailyBandwidthLimit)}
                      </span>
                    </td>
                    <td className="p-4 text-sm text-gray-500">
                      {new Date(u.createdAt).toLocaleDateString(
                        LOCALE_DATE_MAP[locale as keyof typeof LOCALE_DATE_MAP] || 'en-US',
                      )}
                    </td>
                    <td className="p-4 text-right space-x-2 whitespace-nowrap">
                      <button
                        onClick={() => onSelectUser(u)}
                        className="px-3 py-1.5 bg-gray-100 text-gray-700 hover:bg-gray-200 rounded-lg text-sm font-medium transition-colors cursor-pointer"
                      >
                        {t('admin.viewFiles')}
                      </button>
                      <button
                        onClick={() => onEditUser(u)}
                        className="px-3 py-1.5 bg-blue-50 text-blue-600 hover:bg-blue-100 rounded-lg text-sm font-medium transition-colors cursor-pointer"
                      >
                        {t('admin.edit')}
                      </button>
                      <button
                        onClick={() => onResetPassword(u)}
                        className="px-3 py-1.5 bg-orange-50 text-orange-600 hover:bg-orange-100 rounded-lg text-sm font-medium transition-colors cursor-pointer"
                      >
                        {t('admin.resetPassword')}
                      </button>
                      <button
                        onClick={() => onDeleteUser(u.id, u.username)}
                        disabled={currentUserId === u.id}
                        className="px-3 py-1.5 bg-red-50 text-red-600 hover:bg-red-100 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-default"
                      >
                        {t('admin.delete')}
                      </button>
                    </td>
                  </tr>
                );
              })}
              {loading && users.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-8 text-center">
                    <Loader2 className="animate-spin text-blue-500 mx-auto" size={24} />
                  </td>
                </tr>
              )}
              {!loading && users.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-8 text-center text-gray-500">
                    {t('admin.noUsersFound')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {loadingMore && (
            <div className="py-3 text-center">
              <Loader2 className="animate-spin text-blue-500 mx-auto" size={16} />
            </div>
          )}
          {usersHasMore && !loadingMore && users.length > 0 && (
            <div className="py-3 text-center border-t border-gray-100">
              <button
                onClick={onLoadMoreUsers}
                className="px-4 py-2 bg-gray-100 hover:bg-gray-200 rounded-lg text-sm font-medium text-gray-600 transition-colors flex items-center gap-2 mx-auto cursor-pointer"
              >
                <FileSearch size={16} /> {t('dashboard.loadMore')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
