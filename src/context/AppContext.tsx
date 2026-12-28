import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AppMode, AuthMode, IntegrationStatus, User } from '../../shared/types';
import {
  ApiError,
  api,
  clearAccessToken,
  setAccessToken,
  setActiveSimulatedUserId,
  setDemoIdentityHeaderEnabled,
} from '../services/api';

interface AppContextValue {
  users: User[];
  currentUser: User | null;
  setCurrentUserById: (id: string) => void;
  appMode: AppMode;
  authMode: AuthMode;
  allowDemoIdentitySwitch: boolean;
  liveAuthRequired: boolean;
  authError: string | null;
  authErrorCode: string | null;
  isSessionLoading: boolean;
  signInWithToken: (token: string) => Promise<{ ok: boolean; error?: string }>;
  signOut: () => void;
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
  const [liveAuthRequired, setLiveAuthRequired] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authErrorCode, setAuthErrorCode] = useState<string | null>(null);
  const [isSessionLoading, setIsSessionLoading] = useState<boolean>(true);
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
    setIsSessionLoading(true);
    try {
      // Check public liveness first so we never send X-Nexus-User-Id when the backend is in LIVE mode.
      try {
        const live = await api.getLiveHealth();
        if (live.mode === 'LIVE') {
          setAppMode('LIVE');
          setAuthMode('live-verified');
          setAllowDemoIdentitySwitch(false);
          setDemoIdentityHeaderEnabled(false);
        }
      } catch {
        // Proceed to /api/session/me so explicit API errors surface normally.
      }

      const me = await api.getSessionMe();
      setVerifiedUser(me.user);
      setAppMode(me.appMode);
      setAuthMode(me.authMode);
      setAllowDemoIdentitySwitch(me.allowDemoIdentitySwitch);
      setDemoIdentityHeaderEnabled(me.allowDemoIdentitySwitch);
      setLiveAuthRequired(false);
      setAuthError(null);
      setAuthErrorCode(null);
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
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 503)) {
        setVerifiedUser(null);
        setUsers([]);
        setAppMode('LIVE');
        setAuthMode('live-verified');
        setAllowDemoIdentitySwitch(false);
        setDemoIdentityHeaderEnabled(false);
        setLiveAuthRequired(true);
        setAuthError(err.message);
        setAuthErrorCode(err.code);
      }
    } finally {
      setIsSessionLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshContext();
  }, [refreshContext]);

  const signInWithToken = useCallback(
    async (token: string): Promise<{ ok: boolean; error?: string }> => {
      const trimmed = token.trim();
      if (!trimmed) {
        return { ok: false, error: 'Please paste a valid OIDC Bearer access token.' };
      }
      setDemoIdentityHeaderEnabled(false);
      setAccessToken(trimmed);
      try {
        await api.getSessionMe();
        await refreshContext();
        showToast('Signed in with verified LIVE session token.', 'success');
        return { ok: true };
      } catch (err) {
        clearAccessToken();
        const message = err instanceof Error ? err.message : 'Token verification failed.';
        setAuthError(message);
        setAuthErrorCode(err instanceof ApiError ? err.code : 'AUTH_FAILED');
        setLiveAuthRequired(true);
        return { ok: false, error: message };
      }
    },
    [refreshContext, showToast],
  );

  const signOut = useCallback(() => {
    clearAccessToken();
    setVerifiedUser(null);
    setUsers([]);
    setOpenAlertsCount(0);
    setPendingApprovalsCount(0);
    if (appMode === 'LIVE') {
      setLiveAuthRequired(true);
      setAuthError('You have signed out. Provide a verified OIDC token to continue.');
      setAuthErrorCode('SIGNED_OUT');
    }
    showToast('Session token cleared.', 'info');
  }, [appMode, showToast]);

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
        liveAuthRequired,
        authError,
        authErrorCode,
        isSessionLoading,
        signInWithToken,
        signOut,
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
