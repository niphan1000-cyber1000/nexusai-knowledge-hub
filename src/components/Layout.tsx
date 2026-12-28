import { useState, type FormEvent, type ReactNode } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import {
  Activity,
  Bell,
  Bot,
  ChevronLeft,
  ChevronRight,
  Database,
  FileSearch,
  FlaskConical,
  LayoutDashboard,
  Menu,
  MessageSquareText,
  ScrollText,
  Search,
  Settings,
  ShieldAlert,
  UserCheck,
  X,
} from 'lucide-react';
import { useAppContext } from '../context/AppContext';
import { NexusLogo } from './Logo';

const NAV_ITEMS = [
  { to: '/', label: 'Overview', icon: LayoutDashboard },
  { to: '/knowledge-base', label: 'Knowledge Base', icon: Database },
  { to: '/assistant', label: 'AI Assistant', icon: MessageSquareText },
  { to: '/search', label: 'Semantic Search', icon: FileSearch },
  { to: '/agents', label: 'AI Agents', icon: Bot },
  { to: '/evaluation', label: 'Model Evaluation', icon: FlaskConical },
  { to: '/observability', label: 'AI Observability', icon: Activity },
  { to: '/governance', label: 'AI Governance', icon: ShieldAlert },
  { to: '/audit-logs', label: 'Audit Logs', icon: ScrollText },
  { to: '/settings', label: 'Settings', icon: Settings },
];

export function Layout({ children }: { children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [globalQuery, setGlobalQuery] = useState('');
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const navigate = useNavigate();
  const {
    users,
    currentUser,
    setCurrentUserById,
    appMode,
    authMode,
    allowDemoIdentitySwitch,
    signOut,
    workspaceName,
    workspaceDescription,
    integrations,
    openAlertsCount,
    pendingApprovalsCount,
  } = useAppContext();

  const stateColor = (status?: string) => {
    if (status === 'connected') return 'text-emerald-300 font-medium';
    if (status === 'configured') return 'text-cyan-300 font-medium';
    if (status === 'unavailable' || status === 'degraded') return 'text-rose-300 font-medium';
    return 'text-amber-300 font-medium';
  };

  const totalNotif = openAlertsCount + pendingApprovalsCount;

  const handleGlobalSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = globalQuery.trim();
    if (!q) return;
    navigate(`/search?q=${encodeURIComponent(q)}`);
    setGlobalQuery('');
  };

  const renderNavLinks = (onNavigate?: () => void) => (
    <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-0.5" aria-label="Main navigation">
      {NAV_ITEMS.map(({ to, label, icon: Icon }) => (
        <NavLink
          key={to}
          to={to}
          end={to === '/'}
          onClick={onNavigate}
          className={({ isActive }) =>
            `flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
              isActive
                ? 'bg-cyan-500/12 text-cyan-200 border border-cyan-500/25'
                : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/50 border border-transparent'
            }`
          }
          title={collapsed ? label : undefined}
        >
          <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
          {!collapsed && <span className="truncate">{label}</span>}
        </NavLink>
      ))}
    </nav>
  );

  return (
    <div className="min-h-screen flex bg-[#070B14] text-slate-100">
      {/* Desktop Collapsible Sidebar */}
      <aside
        className={`hidden lg:flex flex-col shrink-0 bg-[#0A101D] border-r border-slate-800/80 transition-[width] duration-200 ${
          collapsed ? 'w-[68px]' : 'w-[248px]'
        }`}
      >
        <div className="h-14 flex items-center justify-between px-3.5 border-b border-slate-800/80">
          <button
            type="button"
            onClick={() => navigate('/')}
            className="flex items-center gap-2.5 min-w-0 text-left cursor-pointer"
          >
            <NexusLogo className="w-7 h-7 shrink-0" />
            {!collapsed && (
              <span className="font-semibold text-[15px] tracking-tight text-slate-50 truncate">
                NexusAI
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800/70 transition-colors cursor-pointer"
          >
            {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        </div>

        {!collapsed && (
          <div className="px-4 pt-3 pb-2 border-b border-slate-800/50" title={workspaceDescription || workspaceName}>
            <p className="text-[11px] font-medium text-slate-500">Workspace</p>
            <p className="text-xs font-medium text-slate-200 truncate mt-0.5">{workspaceName}</p>
            {workspaceDescription && (
              <p className="text-[11px] text-slate-500 truncate mt-0.5">{workspaceDescription}</p>
            )}
          </div>
        )}

        {renderNavLinks()}

        {!collapsed && (
          <div className="p-3.5 border-t border-slate-800/70 text-xs text-slate-400">
            <p className="font-medium text-slate-300 truncate">{appMode === 'DEMO' ? 'Demo Environment' : 'Live Environment'}</p>
            <p className="mt-0.5 text-[11px] text-slate-500 leading-relaxed">
              {appMode === 'DEMO'
                ? 'Fictional Apex Global dataset active.'
                : 'Configured backend services enforced.'}
            </p>
          </div>
        )}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex bg-slate-950/75" role="dialog" aria-modal="true" aria-label="Mobile navigation">
          <div className="w-[260px] h-full bg-[#0A101D] border-r border-slate-800 flex flex-col">
            <div className="h-14 flex items-center justify-between px-4 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <NexusLogo className="w-7 h-7" />
                <span className="font-semibold text-[15px] text-slate-50">NexusAI</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileOpen(false)}
                aria-label="Close navigation menu"
                className="p-1.5 rounded-md text-slate-400 hover:text-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {renderNavLinks(() => setMobileOpen(false))}
          </div>
          <button
            type="button"
            aria-label="Close menu backdrop"
            className="flex-1"
            onClick={() => setMobileOpen(false)}
          />
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 h-14 bg-[#070B14]/92 backdrop-blur-md border-b border-slate-800/80 px-4 lg:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0 flex-1 max-w-xl">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-1.5 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800"
            >
              <Menu className="w-5 h-5" />
            </button>

            <form onSubmit={handleGlobalSearch} className="relative flex-1 min-w-0 max-w-md">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={globalQuery}
                onChange={(e) => setGlobalQuery(e.target.value)}
                placeholder="Search policies, runbooks, standards..."
                aria-label="Global enterprise search"
                className="w-full h-9 pl-9 pr-3 rounded-lg bg-[#0D1424] border border-slate-800 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/60"
              />
            </form>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <button
              type="button"
              onClick={() => {
                setHealthOpen((o) => !o);
                setAlertsOpen(false);
                setUserMenuOpen(false);
              }}
              className="hidden sm:inline-flex items-center gap-2 h-8 px-2.5 rounded-lg text-xs font-medium text-slate-300 hover:bg-slate-800/70 border border-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              aria-label="View system health and mode"
            >
              <span>{appMode === 'DEMO' ? 'Demo Mode' : 'Live Mode'}</span>
              <span className="text-slate-600" aria-hidden="true">/</span>
              <span className={integrations?.gemini.status === 'configured' ? 'text-emerald-300' : 'text-amber-300'}>
                {integrations?.gemini.status === 'configured' ? 'API Ready' : 'Local Demo'}
              </span>
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setAlertsOpen((o) => !o);
                  setHealthOpen(false);
                  setUserMenuOpen(false);
                }}
                aria-label={`Notifications (${totalNotif} open)`}
                className="inline-flex items-center gap-1.5 h-8 px-2 rounded-lg text-slate-300 hover:text-slate-100 hover:bg-slate-800/70 transition-colors cursor-pointer"
              >
                <Bell className="w-4 h-4" />
                {totalNotif > 0 && (
                  <span className="text-xs font-mono tabular-nums text-cyan-300 leading-none">
                    {totalNotif}
                  </span>
                )}
              </button>

              {alertsOpen && (
                <div className="absolute right-0 mt-2 w-80 rounded-xl bg-[#0D1424] border border-slate-700/80 p-3 z-40">
                  <div className="flex items-center justify-between pb-2 border-b border-slate-800">
                    <span className="text-xs font-semibold text-slate-100">Notifications</span>
                    <button
                      type="button"
                      onClick={() => setAlertsOpen(false)}
                      className="text-xs text-slate-400 hover:text-slate-200"
                    >
                      Close
                    </button>
                  </div>
                  <div className="py-2 space-y-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        setAlertsOpen(false);
                        navigate('/agents');
                      }}
                      className="w-full text-left p-2 rounded-lg hover:bg-slate-800/70 transition-colors"
                    >
                      <p className="font-medium text-amber-300">{pendingApprovalsCount} pending agent approval(s)</p>
                      <p className="text-slate-400 mt-0.5">Review escalated actions in AI Agents.</p>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAlertsOpen(false);
                        navigate('/governance');
                      }}
                      className="w-full text-left p-2 rounded-lg hover:bg-slate-800/70 transition-colors"
                    >
                      <p className="font-medium text-rose-300">{openAlertsCount} open governance finding(s)</p>
                      <p className="text-slate-400 mt-0.5">Inspect risks and remediation status.</p>
                    </button>
                  </div>
                </div>
              )}

              {healthOpen && (
                <div className="absolute right-0 mt-2 w-80 rounded-xl bg-[#0D1424] border border-slate-700/80 p-3.5 z-40 text-xs">
                  <p className="font-semibold text-slate-100 pb-2 border-b border-slate-800">
                    System Health ({appMode} Mode)
                  </p>
                  <dl className="mt-2.5 space-y-2">
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-400">Backend API</dt>
                      <dd className={stateColor(integrations?.backend.status)}>{integrations?.backend.label ?? 'Checking...'}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-400">Authentication</dt>
                      <dd className={stateColor(integrations?.auth.status)}>{integrations?.auth.label ?? 'Checking...'}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-400">Vector Store</dt>
                      <dd className={stateColor(integrations?.database.status)}>{integrations?.database.label ?? 'Demo Local'}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-400">Embeddings</dt>
                      <dd className={stateColor(integrations?.embeddings.status)}>{integrations?.embeddings.label ?? 'Demo Local'}</dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-slate-400">Gemini Service</dt>
                      <dd className={stateColor(integrations?.gemini.status)}>
                        {integrations?.gemini.label ?? 'Checking...'}
                      </dd>
                    </div>
                  </dl>
                  <button
                    type="button"
                    onClick={() => {
                      setHealthOpen(false);
                      navigate('/settings');
                    }}
                    className="mt-3 w-full py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium transition-colors"
                  >
                    Manage Settings
                  </button>
                </div>
              )}
            </div>

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setUserMenuOpen((o) => !o);
                  setAlertsOpen(false);
                  setHealthOpen(false);
                }}
                aria-label="Open simulated user profile menu"
                className="flex items-center gap-2 h-9 px-2.5 rounded-lg hover:bg-slate-800/70 transition-colors cursor-pointer"
              >
                <div className="w-7 h-7 rounded-full bg-violet-500/20 border border-violet-500/40 flex items-center justify-center text-xs font-semibold text-violet-200">
                  {currentUser?.name.slice(0, 2).toUpperCase() ?? 'ER'}
                </div>
                <div className="hidden md:block text-left leading-tight">
                  <p className="text-xs font-medium text-slate-100 whitespace-nowrap">{currentUser?.name ?? 'Loading...'}</p>
                  <p className="text-[11px] text-slate-400 whitespace-nowrap">{currentUser?.role ?? 'Simulated Role'}</p>
                </div>
              </button>

              {userMenuOpen && (
                <div className="absolute right-0 mt-2 w-72 rounded-xl bg-[#0D1424] border border-slate-700/80 p-2 z-40">
                  <div className="px-2.5 py-2 border-b border-slate-800">
                    <p className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
                      <UserCheck className="w-3.5 h-3.5 text-cyan-300" />
                      {authMode === 'demo-simulated'
                        ? 'DEMO-Only Simulated Identity'
                        : 'Verified Session Identity'}
                    </p>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {authMode === 'demo-simulated'
                        ? 'Used strictly in DEMO mode to explore backend RBAC. Rejected in LIVE mode.'
                        : 'Authenticated by the server verification provider.'}
                    </p>
                  </div>
                  {allowDemoIdentitySwitch ? (
                    <div className="py-1 space-y-0.5">
                      {users.map((u) => (
                        <button
                          key={u.id}
                          type="button"
                          onClick={() => {
                            setCurrentUserById(u.id);
                            setUserMenuOpen(false);
                          }}
                          className={`w-full text-left px-2.5 py-2 rounded-lg text-xs transition-colors cursor-pointer ${
                            u.id === currentUser?.id
                              ? 'bg-cyan-500/15 text-cyan-100'
                              : 'text-slate-300 hover:bg-slate-800/70'
                          }`}
                        >
                          <div className="font-medium">{u.name}</div>
                          <div className="text-[11px] text-slate-400">
                            {u.role} · Max {u.maxClassification}
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="px-2.5 py-2 text-xs text-slate-300 space-y-2">
                      <div>
                        <p className="font-medium">{currentUser?.name}</p>
                        <p className="text-[11px] text-slate-400">{currentUser?.email}</p>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          {currentUser?.role} · Max {currentUser?.maxClassification}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setUserMenuOpen(false);
                          void signOut();
                        }}
                        className="w-full py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium transition-colors cursor-pointer"
                      >
                        Sign out
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        <main className="flex-1 px-4 py-6 lg:px-7 max-w-[1600px] w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
