'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import toast from 'react-hot-toast';
import { AlertCircle, ArrowLeft, Loader2, RefreshCw } from 'lucide-react';
import Button from '@/components/atoms/button';
import {
  fetchAdminUserBasic,
  fetchUserFiles,
  getApiErrorMessage,
  updateAdminUserFileDownloadPolicy,
  deleteUserFile,
} from '@/lib/api';
import type { AdminUserBasic, AdminUserFile } from '@/lib/types';
import { useI18n } from '@/providers/i18n-context';
import { useAppNavigate } from '@/hooks/use-app-navigate';
import AdminUserFilesList from '@/app/admin/components/admin-user-files-list';
import ConfirmModal from '@/app/admin/components/confirm-modal';

interface DownloadPolicyForm {
  downloadLimit24h: string;
  bandwidthLimitGB: string;
}

export default function AdminUserFilesPage() {
  const params = useParams();
  const navigate = useAppNavigate();
  const { t, locale } = useI18n();
  const userId = params.userId as string;
  const [user, setUser] = useState<AdminUserBasic | null>(null);
  const [files, setFiles] = useState<AdminUserFile[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [fileSearch, setFileSearch] = useState('');
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [actionLoading, setActionLoading] = useState<Set<string>>(new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const loadInitial = useCallback(
    async (search?: string) => {
      setLoading(true);
      setLoadError(null);
      setCursor(null);
      setHasMore(true);
      try {
        const [userData, fileData] = await Promise.all([
          fetchAdminUserBasic(userId),
          fetchUserFiles(userId, undefined, search),
        ]);
        setUser(userData);
        setFiles(fileData.data);
        setCursor(fileData.nextCursor);
        setHasMore(fileData.nextCursor !== null);
      } catch (err: unknown) {
        const msg = getApiErrorMessage(err, t('admin.fetchUserFilesError'));
        setLoadError(msg);
        toast.error(msg);
      } finally {
        setLoading(false);
      }
    },
    [userId, t],
  );

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const res = await fetchUserFiles(userId, cursor, fileSearch || undefined);
      setFiles((prev) => [...prev, ...res.data]);
      setCursor(res.nextCursor);
      setHasMore(res.nextCursor !== null);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.fetchUserFilesError')));
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, hasMore, userId, fileSearch, t]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const handleSearch = useCallback(
    (value: string) => {
      setFileSearch(value);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        void loadInitial(value.trim() || undefined);
      }, 400);
    },
    [loadInitial],
  );

  if (loading && !user) {
    return <Loader2 className="animate-spin text-blue-500 mx-auto mt-8" size={24} />;
  }

  if (!user) {
    return (
      <div className="max-w-7xl mx-auto">
        <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-8 text-center space-y-4">
          <AlertCircle className="text-red-500 mx-auto" size={44} />
          <p className="text-gray-700 text-sm">{loadError || t('admin.fetchUserFilesError')}</p>
          <div className="flex items-center justify-center gap-2">
            <Button variant="secondary" leftIcon={<ArrowLeft size={16} />} onClick={() => navigate.push('/admin/users')}>
              {t('admin.users')}
            </Button>
            <Button leftIcon={<RefreshCw size={16} />} onClick={() => void loadInitial(fileSearch.trim() || undefined)}>
              {t('actions.retry')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <AdminUserFilesList
        user={user}
        files={files}
        locale={locale}
        t={t}
        loading={loading}
        loadingMore={loadingMore}
        hasMore={hasMore}
        fileSearch={fileSearch}
        onFileSearch={handleSearch}
        onRefresh={() => void loadInitial(fileSearch.trim() || undefined)}
        onLoadMore={loadMore}
        onBack={() => navigate.push('/admin/users')}
        onDeleteFile={(fileId) => setConfirmDeleteId(fileId)}
        onSavePolicy={async (fileId, form: DownloadPolicyForm) => {
          const actionKey = `policy:${fileId}`;
          setActionLoading((prev) => new Set(prev).add(actionKey));
          try {
            const downloadLimit24h =
              form.downloadLimit24h.trim() === ''
                ? null
                : Number(form.downloadLimit24h);
            const bandwidthLimit24h =
              form.bandwidthLimitGB.trim() === ''
                ? null
                : Math.round(Number(form.bandwidthLimitGB) * 1024 ** 3).toString();

            const updated = await updateAdminUserFileDownloadPolicy(userId, fileId, {
              downloadLimit24h,
              bandwidthLimit24h,
            });

            setFiles((prev) =>
              prev.map((file) =>
                file.id === fileId
                  ? {
                      ...file,
                      downloadLimit24h: updated.downloadLimit24h,
                      downloads24h: updated.downloads24h,
                      bandwidthLimit24h: updated.bandwidthLimit24h,
                      bandwidthUsed24h: updated.bandwidthUsed24h,
                      lastDownloadReset: updated.lastDownloadReset,
                    }
                  : file,
              ),
            );
            toast.success(t('admin.policyUpdated'));
          } catch (err: unknown) {
            toast.error(getApiErrorMessage(err, t('admin.policyUpdateError')));
            throw err;
          } finally {
            setActionLoading((prev) => {
              const next = new Set(prev);
              next.delete(actionKey);
              return next;
            });
          }
        }}
        actionLoading={actionLoading}
      />

      {confirmDeleteId && (
        <ConfirmModal
          title={t('admin.delete')}
          message={t('admin.confirmDeleteFile')}
          loading={confirmLoading}
          t={t}
          onConfirm={async () => {
            setConfirmLoading(true);
            const actionKey = `delete:${confirmDeleteId}`;
            setActionLoading((prev) => new Set(prev).add(actionKey));
            try {
              await deleteUserFile(userId, confirmDeleteId);
              setFiles((prev) => prev.filter((file) => file.id !== confirmDeleteId));
              toast.success(t('admin.deleteFileSuccess'));
              setConfirmDeleteId(null);
            } catch (err: unknown) {
              toast.error(getApiErrorMessage(err, t('admin.deleteFileError')));
            } finally {
              setConfirmLoading(false);
              setActionLoading((prev) => {
                const next = new Set(prev);
                next.delete(actionKey);
                return next;
              });
            }
          }}
          onClose={() => setConfirmDeleteId(null)}
        />
      )}
    </>
  );
}
