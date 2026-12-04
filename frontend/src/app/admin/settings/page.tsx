'use client';

import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { fetchSettings as fetchSettingsApi, formatBytes, getApiErrorMessage, updateSetting } from '@/lib/api';
import type { AdminSetting } from '@/lib/types';
import { useI18n } from '@/providers/i18n-context';
import SystemSettings from '@/app/admin/components/system-settings';

export default function AdminSettingsPage() {
  const { t } = useI18n();
  const [settings, setSettings] = useState<AdminSetting[]>([]);
  const [editingSettings, setEditingSettings] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const loadSettings = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    try {
      const data = await fetchSettingsApi();
      setSettings(data);
      const initial: Record<string, string> = {};
      data.forEach((s) => {
        initial[s.key] = s.value;
      });
      setEditingSettings(initial);
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, t('admin.fetchSettingsError')));
    } finally {
      setLoading(false);
      if (isRefresh) setRefreshing(false);
    }
  }, [t]);

  useEffect(() => {
    void loadSettings(false);
  }, [loadSettings]);

  return (
    <SystemSettings
      settings={settings}
      editingSettings={editingSettings}
      loading={loading}
      refreshing={refreshing}
      savingKey={savingKey}
      t={t}
      formatBytes={formatBytes}
      onRefresh={() => void loadSettings(true)}
      onSettingChange={(key, value) =>
        setEditingSettings((prev) => ({ ...prev, [key]: value }))
      }
      onUpdateSetting={async (key, value) => {
        setSavingKey(key);
        try {
          await updateSetting(key, value);
          toast.success(t('admin.updateSettingSuccess'));
          await loadSettings(false);
        } catch (err: unknown) {
          toast.error(getApiErrorMessage(err, t('admin.updateSettingError')));
        } finally {
          setSavingKey(null);
        }
      }}
    />
  );
}
