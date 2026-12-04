'use client';

import { useEffect, useState, useCallback } from 'react';
import toast from 'react-hot-toast';
import { Loader2 } from 'lucide-react';
import {
  fetchAdminDashboardSummary,
  getApiErrorMessage,
  fetchSystemStats,
  retryAllFailedBuffers,
  clearFailedZipJobs,
  type SystemStats,
} from '@/lib/api';
import { ADMIN_DASHBOARD_POLL_INTERVAL_MS } from '@/lib/constants';
import type { AdminDashboardSummary } from '@/lib/types';
import { useI18n } from '@/providers/i18n-context';
import AdminDashboardOverview from '@/app/admin/components/admin-dashboard-overview';

export default function AdminDashboardPage() {
  const { t } = useI18n();
  const [summary, setSummary] = useState<AdminDashboardSummary | null>(null);
  const [systemStats, setSystemStats] = useState<SystemStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [clearingZips, setClearingZips] = useState(false);

  const fetchData = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const opts = silent ? { skipRequestOverlay: true } : undefined;
      const [summaryData, statsData] = await Promise.all([
        fetchAdminDashboardSummary(opts),
        fetchSystemStats(opts),
      ]);
      setSummary(summaryData);
      setSystemStats(statsData);
      setLastUpdatedAt(new Date());
    } catch (err: unknown) {
      if (!silent) {
        toast.error(getApiErrorMessage(err, t('admin.dashboardLoadError')));
      }
    } finally {
      if (!silent) setRefreshing(false);
    }
  }, [t]);

  useEffect(() => {
    void fetchData(false).finally(() => setLoading(false));
  }, [fetchData]);

  useEffect(() => {
    if (loading) return;
    const interval = setInterval(() => {
      void fetchData(true);
    }, ADMIN_DASHBOARD_POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [loading, fetchData]);

  const handleRetryAll = async () => {
    setRetrying(true);
    try {
      const res = await retryAllFailedBuffers();
      toast.success(t('admin.retriedCount', { count: res.retriedCount }));
      await fetchData(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.retryFailedError')));
    } finally {
      setRetrying(false);
    }
  };

  const handleClearZips = async () => {
    setClearingZips(true);
    try {
      const res = await clearFailedZipJobs();
      toast.success(t('admin.clearedZipJobsCount', { count: res.deletedCount }));
      await fetchData(true);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.clearZipsError')));
    } finally {
      setClearingZips(false);
    }
  };

  if (loading || !summary) {
    return <Loader2 className="animate-spin text-blue-500 mx-auto mt-8" size={24} />;
  }

  return (
    <AdminDashboardOverview
      summary={summary}
      systemStats={systemStats}
      refreshing={refreshing}
      lastUpdatedAt={lastUpdatedAt}
      onRefresh={() => void fetchData(false)}
      onRetryAll={handleRetryAll}
      retrying={retrying}
      onClearZips={handleClearZips}
      clearingZips={clearingZips}
      t={t}
    />
  );
}
