import { Component, Suspense, lazy, useState, type ComponentType, type ErrorInfo, type FormEvent, type ReactNode } from 'react';
import { HashRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ShieldCheck, LogIn, AlertTriangle, ChevronDown, KeyRound, RefreshCw } from 'lucide-react';
import { AppProvider, useAppContext } from './context/AppContext';
import { Layout } from './components/Layout';
import { NexusLogo } from './components/Logo';

function lazyNamed<T extends Record<string, unknown>, K extends keyof T>(
  loader: () => Promise<T>,
  exportName: K,
) {
  return lazy(async () => {
    const mod = await loader();
    return { default: mod[exportName] as ComponentType };
  });
}

const OverviewPage = lazyNamed(() => import('./pages/OverviewPage'), 'OverviewPage');
const KnowledgeBasePage = lazyNamed(() => import('./pages/KnowledgeBasePage'), 'KnowledgeBasePage');
const AssistantPage = lazyNamed(() => import('./pages/AssistantPage'), 'AssistantPage');
const SemanticSearchPage = lazyNamed(() => import('./pages/SemanticSearchPage'), 'SemanticSearchPage');
const AgentsPage = lazyNamed(() => import('./pages/AgentsPage'), 'AgentsPage');
const EvaluationPage = lazyNamed(() => import('./pages/EvaluationPage'), 'EvaluationPage');
const ObservabilityPage = lazyNamed(() => import('./pages/ObservabilityPage'), 'ObservabilityPage');
const GovernancePage = lazyNamed(() => import('./pages/GovernancePage'), 'GovernancePage');
const AuditLogsPage = lazyNamed(() => import('./pages/AuditLogsPage'), 'AuditLogsPage');
const SettingsPage = lazyNamed(() => import('./pages/SettingsPage'), 'SettingsPage');

function isChunkLoadError(error: Error): boolean {
  const msg = `${error.name} ${error.message}`.toLowerCase();
  return (
    msg.includes('chunkloaderror') ||
    msg.includes('failed to fetch dynamically imported module') ||
    msg.includes('error loading dynamically imported module') ||
    msg.includes('loading chunk') ||
    msg.includes('importing a module script failed')
  );
}

function RouteLoadingFallback() {
  return (
    <div className="space-y-5" role="status" aria-live="polite" aria-label="Loading page">
      <div className="h-9 w-56 rounded-lg bg-slate-800/50 animate-pulse" />
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="h-24 rounded-xl bg-slate-800/40 animate-pulse" />
        <div className="h-24 rounded-xl bg-slate-800/40 animate-pulse" />
        <div className="h-24 rounded-xl bg-slate-800/40 animate-pulse" />
      </div>
      <div className="h-64 rounded-xl bg-slate-800/35 animate-pulse" />
    </div>
  );
}

interface RouteErrorBoundaryProps {
  resetKey: string;
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  error: Error | null;
}

class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  state: RouteErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): RouteErrorBoundaryState {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error UI handles recovery without exposing stack traces to end users.
  }

  componentDidUpdate(prevProps: RouteErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }
    const chunkError = isChunkLoadError(error);
    return (
      <div className="rounded-2xl bg-[#0D1424] border border-slate-800 p-8 max-w-lg mx-auto my-10 text-center space-y-4">
        <div className="mx-auto w-11 h-11 rounded-full bg-rose-950/60 border border-rose-800/60 flex items-center justify-center">
          <AlertTriangle className="w-5 h-5 text-rose-300" />
        </div>
        <div className="space-y-1.5">
          <h2 className="text-base font-semibold text-slate-100">
            {chunkError ? 'Unable to load this page update' : 'Something went wrong loading this page'}
          </h2>
          <p className="text-xs text-slate-400 leading-relaxed">
            {chunkError
              ? 'A required application module could not be fetched. This commonly happens after a new deployment or a temporary network interruption.'
              : 'Please retry loading the view or reload the application.'}
          </p>
        </div>
        <div className="flex items-center justify-center gap-3 pt-1">
          {!chunkError && (
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-100 cursor-pointer"
            >
              Try again
            </button>
          )}
          <button
            type="button"
            onClick={this.handleReload}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Reload page
          </button>
        </div>
      </div>
    );
  }
}

function LiveSignInGate() {
  const { authError, authErrorCode, ssoConfig, signInWithSso, signInWithToken } = useAppContext();
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [ssoSubmitting, setSsoSubmitting] = useState(false);
  const [showTokenFallback, setShowTokenFallback] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const isUnavailable = authErrorCode === 'AUTH_PROVIDER_UNAVAILABLE';
  const ssoReady = Boolean(ssoConfig?.ssoConfigured);

  const handleSso = async () => {
    setLocalError(null);
    setSsoSubmitting(true);
    try {
      const result = await signInWithSso();
      if (!result.ok) {
        setLocalError(result.error ?? 'Enterprise SSO sign-in failed.');
      }
    } finally {
      setSsoSubmitting(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    setSubmitting(true);
    try {
      const result = await signInWithToken(token);
      if (!result.ok) {
        setLocalError(result.error ?? 'Authentication failed.');
      } else {
        setToken('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#070B14] text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl bg-[#0D1424] border border-slate-800 p-7 space-y-5 shadow-2xl">
        <div className="flex items-center gap-3">
          <NexusLogo className="w-8 h-8 shrink-0" />
          <div>
            <h1 className="text-lg font-semibold text-slate-50">NexusAI Knowledge Hub</h1>
            <p className="text-xs text-slate-400">LIVE Mode · Verified Enterprise Authentication</p>
          </div>
        </div>

        {isUnavailable ? (
          <div className="rounded-xl bg-rose-950/50 border border-rose-800/70 p-4 text-sm text-rose-100 flex gap-3">
            <AlertTriangle className="w-5 h-5 shrink-0 text-rose-300 mt-0.5" />
            <div className="space-y-1">
              <p className="font-medium">Identity provider not configured (503)</p>
              <p className="text-xs text-rose-200/80 leading-relaxed">
                {authError ||
                  'Configure OIDC_ISSUER, OIDC_AUDIENCE, OIDC_JWKS_URI, and OIDC_CLIENT_ID on the server before signing in. LIVE mode fails closed without verified authentication.'}
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-3.5 text-xs text-slate-300 flex gap-2.5">
              <ShieldCheck className="w-4 h-4 shrink-0 text-cyan-300 mt-0.5" />
              <p className="leading-relaxed">
                Sign in with your organization&apos;s OIDC / Entra ID account. Verified sessions are stored exclusively in server-side <code className="text-cyan-200">HttpOnly</code> cookies.
              </p>
            </div>

            {(localError || authError) && (
              <div className="rounded-lg bg-rose-950/40 border border-rose-800/60 px-3 py-2 text-xs text-rose-200">
                {localError || authError}
              </div>
            )}

            {ssoReady ? (
              <button
                type="button"
                onClick={() => void handleSso()}
                disabled={ssoSubmitting}
                className="w-full inline-flex items-center justify-center gap-2 h-11 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-sm transition-colors cursor-pointer"
              >
                <LogIn className="w-4 h-4" />
                {ssoSubmitting ? 'Waiting for SSO window...' : 'Sign in with Enterprise SSO'}
              </button>
            ) : (
              <div className="rounded-xl bg-amber-950/35 border border-amber-800/50 p-3.5 text-xs text-amber-200 space-y-1.5">
                <p className="font-medium">Interactive SSO popup requires <code className="text-amber-100">OIDC_CLIENT_ID</code></p>
                <p className="text-amber-200/80 leading-relaxed">
                  Register redirect URI <code className="text-cyan-200 break-all">{ssoConfig?.redirectUri ?? `${window.location.origin}/auth/callback`}</code> with your IdP and set <code className="text-amber-100">OIDC_CLIENT_ID</code> on the server.
                </p>
              </div>
            )}

            <div className="pt-1 border-t border-slate-800/80">
              <button
                type="button"
                onClick={() => setShowTokenFallback((v) => !v)}
                className="w-full flex items-center justify-between text-xs text-slate-400 hover:text-slate-200 py-1 cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5" />
                  Developer / Service Bearer Token
                </span>
                <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showTokenFallback ? 'rotate-180' : ''}`} />
              </button>

              {showTokenFallback && (
                <form onSubmit={handleSubmit} className="mt-3 space-y-3">
                  <div>
                    <label htmlFor="live-oidc-token" className="block text-[11px] font-medium text-slate-400 mb-1.5">
                      Bearer JWT (held strictly in JS memory for this tab)
                    </label>
                    <textarea
                      id="live-oidc-token"
                      rows={3}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder="eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9..."
                      autoComplete="off"
                      spellCheck={false}
                      className="w-full rounded-lg bg-[#070B14] border border-slate-700 px-3 py-2 text-xs font-mono text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500/70"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={submitting || !token.trim()}
                    className="w-full inline-flex items-center justify-center gap-2 h-9 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 font-medium text-xs transition-colors cursor-pointer"
                  >
                    {submitting ? 'Verifying token...' : 'Sign In with Bearer Token'}
                  </button>
                </form>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function AppShell() {
  const { appMode, liveAuthRequired, isSessionLoading, currentUser } = useAppContext();
  const location = useLocation();

  if (appMode === 'LIVE' && liveAuthRequired && !currentUser) {
    return <LiveSignInGate />;
  }

  if (appMode === 'LIVE' && isSessionLoading && !currentUser) {
    return (
      <div className="min-h-screen bg-[#070B14] text-slate-300 flex items-center justify-center text-sm">
        Verifying enterprise session...
      </div>
    );
  }

  return (
    <Layout>
      <RouteErrorBoundary resetKey={location.pathname}>
        <Suspense fallback={<RouteLoadingFallback />}>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/knowledge-base" element={<KnowledgeBasePage />} />
            <Route path="/assistant" element={<AssistantPage />} />
            <Route path="/search" element={<SemanticSearchPage />} />
            <Route path="/agents" element={<AgentsPage />} />
            <Route path="/evaluation" element={<EvaluationPage />} />
            <Route path="/observability" element={<ObservabilityPage />} />
            <Route path="/governance" element={<GovernancePage />} />
            <Route path="/audit-logs" element={<AuditLogsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </RouteErrorBoundary>
    </Layout>
  );
}

export default function App() {
  return (
    <HashRouter>
      <AppProvider>
        <AppShell />
      </AppProvider>
    </HashRouter>
  );
}
