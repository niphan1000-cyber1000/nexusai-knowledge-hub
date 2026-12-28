import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AppMode, AuthMode, IntegrationStatus, User, WorkspaceDefaults } from '../../shared/types';
import {
  ApiError,
  api,
  clearAccessToken,
  setAccessToken,
  setActiveSimulatedUserId,
  setDemoIdentityHeaderEnabled,
} from '../services/api';
import { setDisplayTimeZone } from '../components/ui/DataPrimitives';

export interface SsoConfigState {
  ssoConfigured: boolean;
  providerName: string;
  redirectUri: string;
}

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
  ssoConfig: SsoConfigState | null;
  isSessionLoading: boolean;
  signInWithSso: () => Promise<{ ok: boolean; error?: string }>;
  signInWithToken: (token: string) => Promise<{ ok: boolean; error?: string }>;
  signOut: () => Promise<void>;
  workspaceName: string;
  workspaceDescription: string;
  workspaceDefaults: WorkspaceDefaults | null;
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
  const [ssoConfig, setSsoConfig] = useState<SsoConfigState | null>(null);
  const [isSessionLoading, setIsSessionLoading] = useState<boolean>(true);
  const [workspaceName, setWorkspaceName] = useState<string>('Apex Global Technologies');
  const [workspaceDescription, setWorkspaceDescription] = useState<string>('');
  const [workspaceDefaults, setWorkspaceDefaults] = useState<WorkspaceDefaults | null>(null);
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

  const loadSsoConfig = useCallback(async () => {
    try {
      const cfg = await api.getAuthConfig();
      setSsoConfig({
        ssoConfigured: cfg.ssoConfigured,
        providerName: cfg.providerName,
        redirectUri: cfg.redirectUri,
      });
    } catch {
      // Ignore auth config fetch failure on initial mount
    }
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
          void loadSsoConfig();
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
      setWorkspaceDescription(me.workspaceDescription ?? '');
      setWorkspaceDefaults(me.workspaceDefaults ?? null);
      setDisplayTimeZone(me.workspaceDefaults?.timezone);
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
        void loadSsoConfig();
      }
    } finally {
      setIsSessionLoading(false);
    }
  }, [loadSsoConfig]);

  useEffect(() => {
    void refreshContext();
  }, [refreshContext]);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Clear local client state even if cookie revocation request fails
    }
    clearAccessToken();
    setVerifiedUser(null);
    setUsers([]);
    setOpenAlertsCount(0);
    setPendingApprovalsCount(0);
    if (appMode === 'LIVE') {
      setLiveAuthRequired(true);
      setAuthError('You have signed out. Sign in again to continue.');
      setAuthErrorCode('SIGNED_OUT');
    }
    showToast('Signed out cleanly.', 'info');
  }, [appMode, showToast]);

  // Enforce workspace sessionTimeoutMinutes idle timeout in LIVE mode.
  useEffect(() => {
    if (appMode !== 'LIVE' || !verifiedUser || !workspaceDefaults?.sessionTimeoutMinutes) {
      return;
    }
    const timeoutMs = Math.max(5, workspaceDefaults.sessionTimeoutMinutes) * 60_000;
    let timerId = window.setTimeout(() => {
      void signOut();
      showToast('Session timed out due to inactivity.', 'info');
    }, timeoutMs);

    const resetTimer = () => {
      window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        void signOut();
        showToast('Session timed out due to inactivity.', 'info');
      }, timeoutMs);
    };

    const events = ['mousedown', 'keydown', 'scroll', 'touchstart'] as const;
    events.forEach((ev) => window.addEventListener(ev, resetTimer, { passive: true }));
    return () => {
      window.clearTimeout(timerId);
      events.forEach((ev) => window.removeEventListener(ev, resetTimer));
    };
  }, [appMode, verifiedUser, workspaceDefaults?.sessionTimeoutMinutes, signOut, showToast]);

  const signInWithSso = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    setDemoIdentityHeaderEnabled(false);
    clearAccessToken();
    try {
      const { url } = await api.getAuthUrl();
      const popup = window.open(url, 'nexus_oidc_sso', 'width=520,height=680,menubar=no,toolbar=no');
      if (!popup) {
        return { ok: false, error: 'Popup was blocked by the browser. Allow popups for this site and try again.' };
      }

      const outcome = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        let settled = false;
        const finish = (res: { ok: boolean; error?: string }) => {
          if (settled) return;
          settled = true;
          window.removeEventListener('message', onMessage);
          window.clearInterval(pollTimer);
          resolve(res);
        };

        const onMessage = (event: MessageEvent) => {
          if (event.origin !== window.location.origin) return;
          if (event.source !== popup) return;
          const data = event.data as { type?: string; error?: string } | null;
          if (data?.type === 'OAUTH_AUTH_SUCCESS') {
            finish({ ok: true });
          } else if (data?.type === 'OAUTH_AUTH_ERROR') {
            finish({ ok: false, error: data.error || 'Enterprise SSO authentication failed.' });
          }
        };

        const pollTimer = window.setInterval(() => {
          if (popup.closed) {
            // Delay briefly so an immediately preceding postMessage settles first
            window.setTimeout(() => {
              finish({ ok: false, error: 'SSO sign-in window closed before completing authentication.' });
            }, 300);
          }
        }, 400);

        window.addEventListener('message', onMessage);
      });

      if (!outcome.ok) {
        return outcome;
      }

      await refreshContext();
      showToast('Signed in via Enterprise SSO.', 'success');
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to start Enterprise SSO login.';
      setAuthError(message);
      setAuthErrorCode(err instanceof ApiError ? err.code : 'SSO_FAILED');
      return { ok: false, error: message };
    }
  }, [refreshContext, showToast]);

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
        showToast('Signed in with verified Bearer token.', 'success');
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
        ssoConfig,
        isSessionLoading,
        signInWithSso,
        signInWithToken,
        signOut,
        workspaceName,
        workspaceDescription,
        workspaceDefaults,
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
