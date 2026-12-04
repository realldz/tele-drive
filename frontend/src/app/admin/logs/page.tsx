'use client';

import { Suspense } from 'react';
import { Loader2 } from 'lucide-react';
import { useI18n } from '@/providers/i18n-context';
import LogViewer from '@/app/admin/components/log-viewer';

export default function AdminLogsPage() {
  const { t } = useI18n();
  return (
    <Suspense fallback={<Loader2 className="animate-spin text-blue-500 mx-auto mt-8" size={24} />}>
      <LogViewer t={t} />
    </Suspense>
  );
}
