'use client';

import { ShieldAlert, X, LogOut, User, Users, Settings, ArrowLeft, Logs, Server, Globe } from 'lucide-react';
import { LOCALE_LABELS, useI18n, type Locale } from '@/providers/i18n-context';
import type { UserRole } from '@/lib/types';
import { usePathname } from 'next/navigation';
import { useAppNavigate } from '@/hooks/use-app-navigate';

interface UserInfo {
  id: string;
  username: string;
  role: UserRole | string;
}

interface AdminSidebarProps {
  user: UserInfo | null;
  onLogout: () => void;
  onBackHome: () => void;
  isMobileOpen: boolean;
  setIsMobileOpen: (v: boolean) => void;
}

export default function AdminSidebar({
  user, onLogout, onBackHome,
  isMobileOpen, setIsMobileOpen,
}: AdminSidebarProps) {
  const { t, locale, setLocale } = useI18n();
  const pathname = usePathname();
  const navigateTo = useAppNavigate();

  const isDashboard = pathname === '/admin';
  const isNodes = pathname.startsWith('/admin/nodes');
  const isUsers = pathname.startsWith('/admin/users');
  const isSettings = pathname === '/admin/settings';
  const isLogs = pathname === '/admin/logs';

  const navigate = (href: string) => {
    setIsMobileOpen(false);
    navigateTo.push(href);
  };

  return (
    <>
      {isMobileOpen && <div className="fixed inset-0 bg-black/50 z-20 md:hidden" onClick={() => setIsMobileOpen(false)} />}

      <aside className={`fixed md:static inset-y-0 left-0 w-64 bg-slate-900 border-r border-slate-800 flex flex-col transition-transform duration-300 z-30 ${isMobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'}`}>
        <div className="p-6 flex items-center justify-between">
          <h1 className="text-2xl font-bold tracking-tight text-white">Tele-Drive</h1>
          <button className="md:hidden text-slate-400 hover:text-white" onClick={() => setIsMobileOpen(false)} aria-label={t('common.cancel')}><X size={24} /></button>
        </div>
        <div className="px-6 mb-4">
          <div className="inline-flex items-center gap-2 bg-amber-500/20 text-amber-500 px-3 py-1.5 rounded-lg text-sm font-bold tracking-wide border border-amber-500/30">
            <ShieldAlert size={16} /> {t('admin.panel')}
          </div>
        </div>
        <nav className="flex-1 px-4 space-y-1.5 overflow-y-auto mt-2">
          <button onClick={() => navigate('/admin')}
            className={`w-full hover:cursor-pointer flex items-center gap-3 px-4 py-3 rounded-lg text-left font-medium transition-colors ${isDashboard ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-300 hover:bg-white/5 hover:text-white'}`}>
            <ShieldAlert size={20} /> {t('admin.dashboard')}
          </button>
          <button onClick={() => navigate('/admin/nodes')}
            className={`w-full hover:cursor-pointer flex items-center gap-3 px-4 py-3 rounded-lg text-left font-medium transition-colors ${isNodes ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-300 hover:bg-white/5 hover:text-white'}`}>
            <Server size={20} /> {t('admin.nodes')}
          </button>
          <button onClick={() => navigate('/admin/users')}
            className={`w-full hover:cursor-pointer flex items-center gap-3 px-4 py-3 rounded-lg text-left font-medium transition-colors ${isUsers ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-300 hover:bg-white/5 hover:text-white'}`}>
            <Users size={20} /> {t('admin.users')}
          </button>
          <button onClick={() => navigate('/admin/settings')}
            className={`w-full hover:cursor-pointer flex items-center gap-3 px-4 py-3 rounded-lg text-left font-medium transition-colors ${isSettings ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-300 hover:bg-white/5 hover:text-white'}`}>
            <Settings size={20} /> {t('admin.systemSettings')}
          </button>
          <button onClick={() => navigate('/admin/logs')}
            className={`w-full hover:cursor-pointer flex items-center gap-3 px-4 py-3 rounded-lg text-left font-medium transition-colors ${isLogs ? 'bg-blue-600 text-white shadow-sm' : 'text-slate-300 hover:bg-white/5 hover:text-white'}`}>
            <Logs size={20} /> {t('admin.logs')}
          </button>
          <div className="pt-4 mt-4 border-t border-slate-800" />
          <button onClick={onBackHome} className="w-full hover:cursor-pointer flex items-center gap-3 px-4 py-3 rounded-lg text-left font-medium text-slate-300 hover:bg-white/5 hover:text-white transition-colors">
            <ArrowLeft size={20} /> {t('admin.backHome')}
          </button>
        </nav>
        <div className="p-4 border-t border-slate-800 space-y-3">
          <div className="flex items-center gap-2 rounded-lg bg-slate-800/80 px-3 py-1.5 text-xs text-slate-300">
            <Globe size={14} className="text-slate-400 flex-shrink-0" />
            <select
              value={locale}
              onChange={(e) => setLocale(e.target.value as Locale)}
              aria-label={t('sidebar.language')}
              className="w-full bg-transparent !text-slate-100 font-medium outline-none cursor-pointer"
            >
              {(Object.keys(LOCALE_LABELS) as Locale[]).map((loc) => (
                <option key={loc} value={loc} className="bg-slate-900 text-white">
                  {LOCALE_LABELS[loc]}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-slate-800 flex items-center justify-center flex-shrink-0"><User size={20} className="text-slate-400" /></div>
            <div className="overflow-hidden">
              <p className="font-medium text-white truncate text-sm">{user?.username}</p>
              <button onClick={onLogout} className="text-xs text-slate-400 hover:text-white transition-colors flex items-center gap-1 mt-1 cursor-pointer"><LogOut size={12} /> {t('admin.logout')}</button>
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
