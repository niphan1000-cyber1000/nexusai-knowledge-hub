import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AppMode, IntegrationStatus, User } from '../../shared/types';
import { api, setActiveSimulatedUserId } from '../services/api';

interface AppContextValue {
  users: User[];
  currentUser: User | null;
  setCurrentUserById: (id: string) => void;
  appMode: AppMode;
  workspaceName: string;
  integrations: IntegrationStatus | null;
  refreshContext: () => Promise<void>;
  toast: { message: string; tone: 'info' | 'success' | 'error' } | null;
  showToast: (message: string, tone?: 'info' | 'success' | 'error') => void;
  openAlertsCount: number;
  pendingApprovalsCount: number;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [users, setUsers] = useState<User[]>([]);
  const [currentUserId, setCurrentUserId] = useState<string>('user-admin');
  const [appMode, setAppMode] = useState<AppMode>('DEMO');
  const [workspaceName, setWorkspaceName] = useState<string>('Apex Global Technologies');
  const [integrations, setIntegrations] = useState<IntegrationStatus | null>(null);
  const [openAlertsCount, setOpenAlertsCount] = useState<number>(0);
  const [pendingApprovalsCount, setPendingApprovalsCount] = useState<number>(0);
  const [toast, setToast] = useState<{ message: string; tone: 'info' | 'success' | 'error' } | null>(null);

  const showToast = useCallback((message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    setToast({ message, tone });
    window.setTimeout(() => {
      setToast((prev) => (prev?.message === message ? null : prev));
    }, 3600);
  }, []);

  const refreshContext = useCallback(async () => {
    try {
      const [uRes, sRes, gRes] = await Promise.all([
        api.getUsers(),
        api.getSettings(),
        api.getGovernance(),
      ]);
      setUsers(uRes.users);
      setAppMode(sRes.settings.general.appMode);
      setWorkspaceName(sRes.settings.general.workspaceName);
      setIntegrations(sRes.integrations);
      setOpenAlertsCount(gRes.findings.filter((f) => f.status === 'Open' || f.status === 'In Remediation').length);
      setPendingApprovalsCount(gRes.approvals.filter((a) => !a.decision).length);
    } catch {
      // Keep UI responsive if initial health call lags
    }
  }, []);

  useEffect(() => {
    void refreshContext();
  }, [refreshContext]);

  const setCurrentUserById = useCallback(
    (id: string) => {
      setCurrentUserId(id);
      setActiveSimulatedUserId(id);
      const selected = users.find((u) => u.id === id);
      if (selected) {
        showToast(`Switched simulated identity to ${selected.name} (${selected.role})`, 'info');
      }
    },
    [users, showToast],
  );

  const currentUser = users.find((u) => u.id === currentUserId) ?? users[0] ?? null;

  return (
    <AppContext.Provider
      value={{
        users,
        currentUser,
        setCurrentUserById,
        appMode,
        workspaceName,
        integrations,
        refreshContext,
        toast,
        showToast,
        openAlertsCount,
        pendingApprovalsCount,
      }}
    >
      {children}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 rounded-lg px-4 py-2.5 text-sm border shadow-lg transition-opacity ${
            toast.tone === 'error'
              ? 'bg-rose-950/95 border-rose-700/70 text-rose-100'
              : toast.tone === 'success'
                ? 'bg-emerald-950/95 border-emerald-700/70 text-emerald-100'
                : 'bg-[#0F172A]/95 border-slate-700 text-slate-100'
          }`}
        >
          {toast.message}
        </div>
      )}
    </AppContext.Provider>
  );
}

export function useAppContext(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useAppContext must be used inside AppProvider');
  return ctx;
}
