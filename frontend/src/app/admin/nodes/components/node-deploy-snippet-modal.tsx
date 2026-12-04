'use client';

import { useState } from 'react';
import { AlertTriangle, Check, Copy, Terminal } from 'lucide-react';
import Modal from '@/components/molecules/modal';
import Button from '@/components/atoms/button';
import { COPY_FEEDBACK_RESET_MS } from '@/lib/constants';
import type { TransferNodeProvisionResponse } from '@/lib/api';

interface NodeDeploySnippetModalProps {
  provision: TransferNodeProvisionResponse | null;
  onClose: () => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

type SnippetTab = 'compose' | 'dockerRun';

export default function NodeDeploySnippetModal({
  provision,
  onClose,
  t,
}: NodeDeploySnippetModalProps) {
  const [activeTab, setActiveTab] = useState<SnippetTab>('compose');
  const [copiedField, setCopiedField] = useState<'token' | 'snippet' | null>(null);

  if (!provision) return null;

  const copyText = async (text: string, field: 'token' | 'snippet') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), COPY_FEEDBACK_RESET_MS);
    } catch {
      // Clipboard API unavailable
    }
  };

  const currentSnippet =
    activeTab === 'compose' ? provision.composeSnippet : provision.dockerRunCommand;

  return (
    <Modal
      isOpen={Boolean(provision)}
      onClose={onClose}
      title={t('admin.nodeDeployTitle', { name: provision.node.name })}
      size="lg"
      variant="admin"
      dismissOnBackdrop={false}
      footer={
        <Button variant="primary" onClick={onClose}>
          {t('admin.nodeDeployDone')}
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 flex items-start gap-3">
          <AlertTriangle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
          <p className="text-xs text-amber-800 leading-relaxed">
            {t('admin.nodeTokenOnceWarning')}
          </p>
        </div>

        <div className="space-y-1.5">
          <label className="text-xs font-semibold uppercase text-gray-500 block">
            NODE_TOKEN
          </label>
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded-lg border border-gray-200 bg-slate-50 px-3 py-2 text-xs font-mono text-slate-900 break-all">
              {provision.rawToken}
            </code>
            <Button
              size="sm"
              variant="outline"
              leftIcon={copiedField === 'token' ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
              onClick={() => void copyText(provision.rawToken, 'token')}
            >
              {copiedField === 'token' ? t('s3.copied') : t('s3.copy')}
            </Button>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-1">
              <button
                type="button"
                onClick={() => setActiveTab('compose')}
                className={`rounded-md px-3 py-1 text-xs font-medium transition cursor-pointer ${
                  activeTab === 'compose'
                    ? 'bg-white text-gray-900 shadow-sm'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                docker-compose.transfer.yml
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('dockerRun')}
                className={`rounded-md px-3 py-1 text-xs font-medium transition cursor-pointer ${
                  activeTab === 'dockerRun'
                    ? 'bg-white text-gray-900 shadow-sm'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                <span className="inline-flex items-center gap-1">
                  <Terminal size={12} /> docker run
                </span>
              </button>
            </div>

            <Button
              size="sm"
              variant="outline"
              leftIcon={copiedField === 'snippet' ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
              onClick={() => void copyText(currentSnippet, 'snippet')}
            >
              {copiedField === 'snippet' ? t('s3.copied') : t('s3.copy')}
            </Button>
          </div>

          <pre className="rounded-xl bg-slate-900 text-slate-100 p-4 text-xs font-mono overflow-x-auto max-h-72 leading-relaxed">
            {currentSnippet}
          </pre>
        </div>
      </div>
    </Modal>
  );
}
