import { useState, type FormEvent } from 'react';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ShieldCheck, LogIn, AlertTriangle } from 'lucide-react';
import { AppProvider, useAppContext } from './context/AppContext';
import { Layout } from './components/Layout';
import { NexusLogo } from './components/Logo';
import { OverviewPage } from './pages/OverviewPage';
import { KnowledgeBasePage } from './pages/KnowledgeBasePage';
import { AssistantPage } from './pages/AssistantPage';
import { SemanticSearchPage } from './pages/SemanticSearchPage';
import { AgentsPage } from './pages/AgentsPage';
import { EvaluationPage } from './pages/EvaluationPage';
import { ObservabilityPage } from './pages/ObservabilityPage';
import { GovernancePage } from './pages/GovernancePage';
import { AuditLogsPage } from './pages/AuditLogsPage';
import { SettingsPage } from './pages/SettingsPage';

function LiveSignInGate() {
  const { authError, authErrorCode, signInWithToken } = useAppContext();
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const isUnavailable = authErrorCode === 'AUTH_PROVIDER_UNAVAILABLE';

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
                  'Configure OIDC_ISSUER, OIDC_AUDIENCE, and OIDC_JWKS_URI on the server before signing in. LIVE mode fails closed without verified authentication.'}
              </p>
            </div>
          </div>
        ) : (
          <>
            <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-3.5 text-xs text-slate-300 flex gap-2.5">
              <ShieldCheck className="w-4 h-4 shrink-0 text-cyan-300 mt-0.5" />
              <p className="leading-relaxed">
                Simulated demo identities are disabled in LIVE mode. Submit a verified OIDC/Entra ID Bearer JWT
                issued for this workspace. Tokens are held only in <code className="text-cyan-200">sessionStorage</code> for this browser tab.
              </p>
            </div>

            {(localError || authError) && (
              <div className="rounded-lg bg-rose-950/40 border border-rose-800/60 px-3 py-2 text-xs text-rose-200">
                {localError || authError}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="live-oidc-token" className="block text-xs font-medium text-slate-300 mb-1.5">
                  OIDC Bearer Access Token
                </label>
                <textarea
                  id="live-oidc-token"
                  rows={4}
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
                className="w-full inline-flex items-center justify-center gap-2 h-10 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-sm transition-colors cursor-pointer"
              >
                <LogIn className="w-4 h-4" />
                {submitting ? 'Verifying token...' : 'Sign In to LIVE Workspace'}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

function AppShell() {
  const { appMode, liveAuthRequired, isSessionLoading, currentUser } = useAppContext();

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
