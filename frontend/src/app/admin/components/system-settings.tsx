'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AdminSetting } from '@/lib/types';
import { Database, Activity, Server, Cloud, Info, Check, Users, Loader2, RefreshCw } from 'lucide-react';
import Button from '@/components/atoms/button';

const BYTE_SETTING_KEYS = [
  'DEFAULT_USER_QUOTA',
  'DEFAULT_GUEST_BANDWIDTH',
  'DEFAULT_DAILY_BANDWIDTH_LIMIT',
  'MAX_BUFFER_FILE_SIZE',
];

const SECONDS_SETTING_KEYS = [
  'DOWNLOAD_URL_TTL_SECONDS',
  'PREVIEW_URL_TTL_SECONDS',
  'STREAM_COOKIE_TTL_SECONDS',
  'CDN_CACHE_TTL_SECONDS',
  'CDN_CACHE_WINDOW_SECONDS',
];

const BOOLEAN_SETTING_KEYS = [
  'ENABLE_MULTI_THREAD_DOWNLOAD',
  'S3_PUBLIC_ACCESS_ENABLED',
  'REGISTRATION_ENABLED',
];

type Translate = (key: string, params?: Record<string, string | number>) => string;

interface SettingValueProps {
  setting: AdminSetting;
  editingValue: string | undefined;
  saving: boolean;
  t: Translate;
  formatBytes: (bytes: string | number) => string;
  onSettingChange: (key: string, value: string) => void;
  onUpdateSetting: (key: string, value: string) => void;
}

function getSettingHint(
  key: string,
  value: string,
  formatBytes: (b: string | number) => string,
  t: Translate,
): string {
  const upperKey = key.toUpperCase();
  if (BYTE_SETTING_KEYS.includes(upperKey)) return formatBytes(value);
  if (SECONDS_SETTING_KEYS.includes(upperKey)) return t('admin.unitSeconds', { count: value });
  if (BOOLEAN_SETTING_KEYS.includes(upperKey)) {
    return value === 'true' ? t('admin.enabled') : t('admin.disabled');
  }
  if (upperKey === 'MAX_BUFFER_DISK_MB') return `${value} MB`;
  if (upperKey === 'DISPATCH_CONCURRENCY') {
    return value === '0' ? t('admin.unitAuto') : t('admin.unitWorkers', { count: value });
  }
  if (upperKey === 'BUFFER_TTL_HOURS') return t('admin.unitHours', { count: value });
  if (upperKey === 'BUFFER_MAX_RETRIES') return t('admin.unitRetries', { count: value });
  if (upperKey === 'TRANSFER_OFFLINE_GRACE_MINUTES') {
    return t('admin.unitMinutes', { count: value });
  }
  if (upperKey === 'DEFAULT_FILE_DOWNLOAD_LIMIT' || upperKey === 'DEFAULT_DAILY_BANDWIDTH_LIMIT') {
    return value === '0' ? t('admin.noLimit') : value;
  }
  return value;
}

const TABS = [
  { id: 'account', icon: Users, label: 'admin.tabAccount' },
  { id: 'storage', icon: Database, label: 'admin.tabStorage' },
  { id: 'bandwidth', icon: Activity, label: 'admin.tabBandwidth' },
  { id: 'buffer', icon: Server, label: 'admin.tabBuffer' },
  { id: 's3', icon: Cloud, label: 'admin.tabS3' },
] as const;

type TabId = (typeof TABS)[number]['id'];

const KEY_TO_GROUP: Record<string, TabId> = {
  REGISTRATION_ENABLED: 'account',

  DEFAULT_USER_QUOTA: 'storage',
  MAX_CONCURRENT_CHUNKS: 'storage',
  DOWNLOAD_URL_TTL_SECONDS: 'storage',
  PREVIEW_URL_TTL_SECONDS: 'storage',
  STREAM_COOKIE_TTL_SECONDS: 'storage',

  DEFAULT_GUEST_BANDWIDTH: 'bandwidth',
  DEFAULT_FILE_DOWNLOAD_LIMIT: 'bandwidth',
  DEFAULT_DAILY_BANDWIDTH_LIMIT: 'bandwidth',
  ENABLE_MULTI_THREAD_DOWNLOAD: 'bandwidth',
  CDN_CACHE_MODE: 'bandwidth',
  CDN_CACHE_TTL_SECONDS: 'bandwidth',
  CDN_CACHE_WINDOW_SECONDS: 'bandwidth',

  MAX_BUFFER_FILE_SIZE: 'buffer',
  MAX_BUFFER_DISK_MB: 'buffer',
  DISPATCH_CONCURRENCY: 'buffer',
  BUFFER_TTL_HOURS: 'buffer',
  BUFFER_MAX_RETRIES: 'buffer',
  TRANSFER_OFFLINE_GRACE_MINUTES: 'buffer',

  S3_PUBLIC_ACCESS_ENABLED: 's3',
  CDN_CACHE_MODE_PUBLIC_S3: 's3',
};

const getSettingGroup = (key: string): TabId => KEY_TO_GROUP[key.toUpperCase()] || 'storage';

function SettingCard({
  setting,
  editingValue,
  saving,
  t,
  formatBytes,
  onSettingChange,
  onUpdateSetting,
}: SettingValueProps) {
  const currentValue = editingValue ?? setting.value;
  const isChanged = editingValue !== undefined && editingValue !== setting.value;

  const handleUpdate = useCallback(() => {
    onUpdateSetting(setting.key, currentValue);
  }, [setting.key, currentValue, onUpdateSetting]);

  const handleChange = useCallback((val: string) => {
    onSettingChange(setting.key, val);
  }, [setting.key, onSettingChange]);

  const hint = getSettingHint(setting.key, currentValue, formatBytes, t);
  const isBoolean = BOOLEAN_SETTING_KEYS.includes(setting.key.toUpperCase());

  const exactTitleKey = `settings.${setting.key}.title`;
  const upperTitleKey = `settings.${setting.key.toUpperCase()}.title`;
  const exactDescKey = `settings.${setting.key}.description`;
  const upperDescKey = `settings.${setting.key.toUpperCase()}.description`;

  const title =
    t(exactTitleKey) !== exactTitleKey
      ? t(exactTitleKey)
      : t(upperTitleKey) !== upperTitleKey
        ? t(upperTitleKey)
        : setting.key;
  const desc =
    t(exactDescKey) !== exactDescKey
      ? t(exactDescKey)
      : t(upperDescKey) !== upperDescKey
        ? t(upperDescKey)
        : '';

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-5 flex flex-col justify-between gap-4 transition-all duration-200 hover:shadow-md">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start justify-between gap-2">
          <h3 className="font-semibold text-gray-800 text-sm md:text-base leading-tight">
            {title}
          </h3>
          <span className="font-mono text-[10px] bg-gray-100 text-gray-600 px-1.5 py-0.5 rounded flex-shrink-0">
            {setting.key.toUpperCase()}
          </span>
        </div>
        {desc && (
          <p className="text-xs text-gray-500 leading-normal flex items-start gap-1">
            <Info className="w-3.5 h-3.5 mt-0.5 text-gray-400 flex-shrink-0" />
            <span>{desc}</span>
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-3">
          {isBoolean ? (
            <select
              value={currentValue}
              onChange={(e) => handleChange(e.target.value)}
              className="flex-1 w-full border border-gray-300 rounded-lg px-3 py-1.5 focus:ring focus:ring-blue-100 focus:border-blue-500 outline-none text-sm bg-white"
            >
              <option value="true">{t('admin.enabled')}</option>
              <option value="false">{t('admin.disabled')}</option>
            </select>
          ) : (
            <input
              type="text"
              value={currentValue}
              onChange={(e) => handleChange(e.target.value)}
              className="flex-1 w-full border border-gray-300 rounded-lg px-3 py-1.5 focus:ring focus:ring-blue-100 focus:border-blue-500 outline-none text-sm font-mono"
              aria-label={`Setting ${setting.key}`}
            />
          )}
          {hint && (
            <span className="text-xs font-semibold text-gray-500 bg-gray-50 px-2.5 py-1 rounded-lg border border-gray-100 text-right flex-shrink-0 min-w-[5rem]">
              {hint}
            </span>
          )}
        </div>
      </div>

      <div className="flex justify-end pt-1">
        <button
          onClick={handleUpdate}
          disabled={!isChanged || saving}
          className="flex items-center justify-center gap-1.5 px-4 py-1.5 bg-blue-50 text-blue-600 hover:bg-blue-100 disabled:bg-gray-100 disabled:text-gray-400 rounded-lg text-xs font-semibold transition-all shadow-sm active:scale-95 cursor-pointer disabled:cursor-default"
        >
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
          {t('admin.update')}
        </button>
      </div>
    </div>
  );
}

interface SystemSettingsProps {
  settings: AdminSetting[];
  editingSettings: Record<string, string>;
  loading?: boolean;
  refreshing?: boolean;
  savingKey?: string | null;
  t: Translate;
  formatBytes: (bytes: string | number) => string;
  onRefresh?: () => void;
  onSettingChange: (key: string, value: string) => void;
  onUpdateSetting: (key: string, value: string) => void;
}

export default function SystemSettings({
  settings,
  editingSettings,
  loading = false,
  refreshing = false,
  savingKey = null,
  t,
  formatBytes,
  onRefresh,
  onSettingChange,
  onUpdateSetting,
}: SystemSettingsProps) {
  const [activeTab, setActiveTab] = useState<TabId>('storage');

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        (document.activeElement as HTMLElement)?.blur();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const filteredSettings = settings.filter((s) => getSettingGroup(s.key) === activeTab);

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">{t('admin.settingsTitle')}</h1>
          <p className="text-sm text-gray-500 mt-1">{t('admin.settingsDescription')}</p>
        </div>

        {onRefresh && (
          <Button
            variant="outline"
            size="sm"
            loading={refreshing}
            leftIcon={<RefreshCw size={15} />}
            onClick={onRefresh}
          >
            {t('admin.logsRefresh')}
          </Button>
        )}
      </div>

      {loading && settings.length === 0 ? (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-200 p-10 text-center text-gray-500">
          <Loader2 className="animate-spin mx-auto mb-3 text-blue-500" size={24} />
          {t('admin.loadingSettings')}
        </div>
      ) : (
        <>
          <div className="flex border-b border-gray-200 overflow-x-auto no-scrollbar">
            {TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex items-center gap-2 px-5 py-3 border-b-2 font-medium text-sm transition-all whitespace-nowrap outline-none cursor-pointer ${
                    isActive
                      ? 'border-blue-600 text-blue-600 font-semibold'
                      : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {t(tab.label)}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {filteredSettings.map((setting) => (
              <SettingCard
                key={setting.key}
                setting={setting}
                editingValue={editingSettings[setting.key]}
                saving={savingKey === setting.key}
                t={t}
                formatBytes={formatBytes}
                onSettingChange={onSettingChange}
                onUpdateSetting={onUpdateSetting}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
