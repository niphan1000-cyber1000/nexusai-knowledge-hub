import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AppMode, AuthMode, IntegrationStatus, User } from '../../shared/types';
import { api, setActiveSimulatedUserId, setDemoIdentityHeaderEnabled } from '../services/api';

interface AppContextValue {
  users: User[];
  currentUser: User | null;
  setCurrentUserById: (id: string) => void;
  appMode: AppMode;
  authMode: AuthMode;
  allowDemoIdentitySwitch: boolean;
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
  const [verifiedUser, setVerifiedUser] = useState<User | null>(null);
  const [appMode, setAppMode] = useState<AppMode>('DEMO');
  const [authMode, setAuthMode] = useState<AuthMode>('demo-simulated');
  const [allowDemoIdentitySwitch, setAllowDemoIdentitySwitch] = useState<boolean>(true);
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
      const me = await api.getSessionMe();
      setVerifiedUser(me.user);
      setAppMode(me.appMode);
      setAuthMode(me.authMode);
      setAllowDemoIdentitySwitch(me.allowDemoIdentitySwitch);
      setDemoIdentityHeaderEnabled(me.allowDemoIdentitySwitch);
      setWorkspaceName(me.workspaceName);
      setIntegrations(me.integrations);

      if (me.allowDemoIdentitySwitch) {
        try {
          const uRes = await api.getUsers();
          setUsers(uRes.users);
        } catch {
          setUsers([]);
        }
      } else {
        setUsers([me.user]);
      }

      // Only query governance summary for roles authorized to read governance findings.
      const canReadGov =
        me.user.role === 'Platform Administrator' ||
        me.user.role === 'Security Auditor' ||
        me.user.role === 'AI Operator';
      if (canReadGov) {
        try {
          const gRes = await api.getGovernance();
          setOpenAlertsCount(gRes.findings.filter((f) => f.status === 'Open' || f.status === 'In Remediation').length);
          setPendingApprovalsCount(gRes.approvals.filter((a) => !a.decision).length);
        } catch {
          setOpenAlertsCount(0);
          setPendingApprovalsCount(0);
        }
      } else {
        setOpenAlertsCount(0);
        setPendingApprovalsCount(0);
      }
    } catch {
      // Keep UI shell responsive if initial health call lags or LIVE auth is missing
    }
  }, []);

  useEffect(() => {
    void refreshContext();
  }, [refreshContext]);

  const setCurrentUserById = useCallback(
    (id: string) => {
      if (!allowDemoIdentitySwitch) {
        showToast('Identity switching is disabled outside DEMO mode.', 'error');
        return;
      }
      setCurrentUserId(id);
      setActiveSimulatedUserId(id);
      const selected = users.find((u) => u.id === id);
      if (selected) {
        showToast(`Switched DEMO-only identity to ${selected.name} (${selected.role})`, 'info');
      }
      void refreshContext();
    },
    [allowDemoIdentitySwitch, users, showToast, refreshContext],
  );

  const currentUser = allowDemoIdentitySwitch
    ? (users.find((u) => u.id === currentUserId) ?? verifiedUser ?? null)
    : verifiedUser;

  return (
    <AppContext.Provider
      value={{
        users,
        currentUser,
        setCurrentUserById,
        appMode,
        authMode,
        allowDemoIdentitySwitch,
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
