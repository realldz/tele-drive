'use client';

import { useState } from 'react';
import { Bot, Check, Plus, Trash2 } from 'lucide-react';
import Button from '@/components/atoms/button';
import type { TelegramBotItem } from '@/lib/api';

interface TelegramBotPoolPanelProps {
  bots: TelegramBotItem[];
  busyBotId: string | null;
  onOpenAddModal: () => void;
  onUpdateBot: (
    bot: TelegramBotItem,
    payload: { isUploadEnabled?: boolean; rateLimitPerMin?: number },
  ) => Promise<void>;
  onDeleteBot: (bot: TelegramBotItem) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

function BotRow({
  bot,
  busy,
  onUpdateBot,
  onDeleteBot,
  t,
}: {
  bot: TelegramBotItem;
  busy: boolean;
  onUpdateBot: TelegramBotPoolPanelProps['onUpdateBot'];
  onDeleteBot: TelegramBotPoolPanelProps['onDeleteBot'];
  t: TelegramBotPoolPanelProps['t'];
}) {
  const [draftRate, setDraftRate] = useState(String(bot.rateLimitPerMin));
  const rateChanged = Number(draftRate) > 0 && Number(draftRate) !== bot.rateLimitPerMin;

  return (
    <tr className="border-b border-gray-100 last:border-b-0">
      <td className="py-3 pr-4">
        <div className="font-semibold text-gray-900">
          {bot.username.startsWith('@') ? bot.username : `@${bot.username}`}
        </div>
        <div className="text-xs font-mono text-gray-500">ID: {String(bot.botId)}</div>
      </td>

      <td className="py-3 pr-4">
        <div className="flex flex-wrap items-center gap-1.5">
          {bot.isMain && (
            <span className="inline-flex items-center rounded-full bg-purple-50 border border-purple-200 px-2 py-0.5 text-xs font-semibold text-purple-700">
              {t('admin.botRoleMain')}
            </span>
          )}
          {bot.isUploadEnabled && (
            <span className="inline-flex items-center rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 text-xs font-semibold text-blue-700">
              {t('admin.botRoleUpload')}
            </span>
          )}
        </div>
      </td>

      <td className="py-3 pr-4">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
            bot.status === 'ACTIVE'
              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
              : 'bg-red-50 text-red-700 border-red-200'
          }`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              bot.status === 'ACTIVE' ? 'bg-emerald-500' : 'bg-red-500'
            }`}
          />
          {t(`admin.botStatus.${bot.status}`)}
        </span>
      </td>

      <td className="py-3 pr-4">
        <div className="inline-flex items-center gap-1.5">
          <input
            type="number"
            min={1}
            max={60}
            value={draftRate}
            disabled={busy}
            onChange={(e) => setDraftRate(e.target.value)}
            className="w-20 rounded-lg border border-gray-300 px-2.5 py-1 text-sm"
          />
          {rateChanged && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              leftIcon={<Check size={14} />}
              onClick={() => void onUpdateBot(bot, { rateLimitPerMin: Math.max(1, Number(draftRate)) })}
            >
              {t('admin.update')}
            </Button>
          )}
        </div>
      </td>

      <td className="py-3 pr-4">
        <button
          type="button"
          disabled={busy}
          onClick={() => void onUpdateBot(bot, { isUploadEnabled: !bot.isUploadEnabled })}
          className={`inline-flex h-6 w-11 items-center rounded-full transition-colors cursor-pointer disabled:opacity-50 ${
            bot.isUploadEnabled ? 'bg-blue-600' : 'bg-gray-300'
          }`}
          aria-label={t('admin.botUploadToggle')}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
              bot.isUploadEnabled ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </td>

      <td className="py-3 text-right">
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          leftIcon={<Trash2 size={14} />}
          onClick={() => onDeleteBot(bot)}
          className="border border-red-200 bg-red-50 text-red-600 hover:bg-red-100 disabled:opacity-40"
        >
          {t('admin.delete')}
        </Button>
      </td>
    </tr>
  );
}

export default function TelegramBotPoolPanel({
  bots,
  busyBotId,
  onOpenAddModal,
  onUpdateBot,
  onDeleteBot,
  t,
}: TelegramBotPoolPanelProps) {
  return (
    <section className="bg-white rounded-2xl border border-gray-200 shadow-sm p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gray-100 pb-4">
        <div className="flex items-start gap-3">
          <div className="h-10 w-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center flex-shrink-0">
            <Bot size={20} />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{t('admin.botPoolTitle')}</h2>
            <p className="text-sm text-gray-500">{t('admin.botPoolDescription')}</p>
          </div>
        </div>

        <Button size="sm" leftIcon={<Plus size={16} />} onClick={onOpenAddModal}>
          {t('admin.botAddButton')}
        </Button>
      </div>

      {bots.length === 0 ? (
        <div className="py-8 text-center text-sm text-gray-500">{t('admin.botPoolEmpty')}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm min-w-[680px]">
            <thead>
              <tr className="text-gray-500 border-b border-gray-200">
                <th className="py-3 pr-4">{t('admin.botColumnIdentity')}</th>
                <th className="py-3 pr-4">{t('admin.role')}</th>
                <th className="py-3 pr-4">{t('share.status')}</th>
                <th className="py-3 pr-4">{t('admin.botRateLimitPerMin')}</th>
                <th className="py-3 pr-4">{t('admin.botUploadToggle')}</th>
                <th className="py-3 text-right">{t('admin.action')}</th>
              </tr>
            </thead>
            <tbody>
              {bots.map((bot) => (
                <BotRow
                  key={`${bot.id}-${bot.rateLimitPerMin}`}
                  bot={bot}
                  busy={busyBotId === bot.id}
                  onUpdateBot={onUpdateBot}
                  onDeleteBot={onDeleteBot}
                  t={t}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
