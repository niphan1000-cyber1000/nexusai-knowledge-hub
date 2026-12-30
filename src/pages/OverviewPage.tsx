import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowRight, RefreshCw } from 'lucide-react';
import type { OverviewDashboardData } from '../../shared/types';
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';
import {
  KpiCard,
  PageHeader,
  Panel,
  StateLabel,
  formatShortDate,
  toneForRisk,
  toneForStatus,
} from '../components/ui/DataPrimitives';

const PIE_COLORS = ['#22D3EE', '#8B5CF6', '#34D399', '#F59E0B', '#64748B'];

export function OverviewPage() {
  const [data, setData] = useState<OverviewDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { currentUser } = useAppContext();
  const navigate = useNavigate();

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getOverview();
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load dashboard overview.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [currentUser?.id]);

  if (loading && !data) {
    return (
      <div className="space-y-6">
        <div className="h-10 w-64 rounded-lg bg-slate-800/50 animate-pulse" />
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-24 rounded-xl bg-slate-800/40 animate-pulse" />
          ))}
        </div>
        <div className="grid lg:grid-cols-2 gap-5">
          <div className="h-72 rounded-xl bg-slate-800/40 animate-pulse" />
          <div className="h-72 rounded-xl bg-slate-800/40 animate-pulse" />
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <Panel className="p-8 text-center">
        <p className="text-sm text-rose-300">{error ?? 'Overview data unavailable.'}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="mt-4 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-medium cursor-pointer"
        >
          Retry
        </button>
      </Panel>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        subtitle={data.dataNotice}
        actions={
          <>
            <button
              type="button"
              onClick={() => void load()}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-[#0D1424] border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => navigate('/assistant')}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white whitespace-nowrap shrink-0 cursor-pointer"
            >
              Ask AI Assistant
            </button>
          </>
        }
      />

      {/* KPI Strip — 11 requested executive metrics */}
      <section aria-label="Key platform metrics" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3.5">
        <KpiCard label="Total documents" value={data.kpis.totalDocuments} meta="Authorized scope" />
        <KpiCard label="Indexed chunks" value={data.kpis.indexedChunks} meta={`${data.kpis.knowledgeBases} knowledge bases`} tone="cyan" />
        <KpiCard label="Total AI queries" value={data.kpis.totalAiQueries} meta="Demo baseline + live" />
        <KpiCard label="Active AI agents" value={data.kpis.activeAiAgents} meta="Bounded allowlists" tone="violet" />
        <KpiCard label="Avg retrieval latency" value={`${data.kpis.avgRetrievalLatencyMs} ms`} meta="Hybrid search" />
        <KpiCard label="Avg response latency" value={`${data.kpis.avgResponseLatencyMs} ms`} meta="Synthesis stage" />
        <KpiCard label="Est. tokens" value={data.kpis.estimatedTokenConsumption.toLocaleString()} meta="Demo + estimated" />
        <KpiCard label="Est. API cost" value={`$${data.kpis.estimatedApiCostUsd.toFixed(2)}`} meta="Configured pricing" />
        <KpiCard label="Eval pass rate" value={`${data.kpis.evaluationSuccessRate}%`} meta="Heuristic baseline" tone="emerald" />
        <KpiCard label="Governance alerts" value={data.kpis.governanceAlerts} meta="Open / remediation" tone={data.kpis.governanceAlerts > 0 ? 'amber' : 'emerald'} />
        <KpiCard label="Knowledge bases" value={data.kpis.knowledgeBases} meta="Apex Global demo" />
        <KpiCard label="Vector backend" value={data.health.database.status === 'connected' ? 'Postgres' : 'Demo Local'} meta={data.mode + ' mode'} />
      </section>

      {/* Primary Charts Row */}
      <section className="grid lg:grid-cols-2 gap-5">
        <Panel className="p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">AI Queries Over Time</h2>
              <p className="text-xs text-slate-400">Grounded queries vs blocked guardrail hits (demo baseline)</p>
            </div>
          </div>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data.queriesOverTime} margin={{ top: 6, right: 12, left: -18, bottom: 0 }}>
                <defs>
                  <linearGradient id="cyanArea" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#22D3EE" stopOpacity={0.28} />
                    <stop offset="95%" stopColor="#22D3EE" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="violetArea" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#8B5CF6" stopOpacity={0.24} />
                    <stop offset="95%" stopColor="#8B5CF6" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                <XAxis dataKey="date" stroke="#64748B" fontSize={11} />
                <YAxis stroke="#64748B" fontSize={11} />
                <Tooltip contentStyle={{ backgroundColor: '#0F172A', border: '1px solid #334155', borderRadius: 8, fontSize: 12 }} />
                <Area type="monotone" dataKey="queries" name="Total queries" stroke="#22D3EE" fill="url(#cyanArea)" strokeWidth={2} />
                <Area type="monotone" dataKey="grounded" name="Grounded" stroke="#8B5CF6" fill="url(#violetArea)" strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel className="p-5">
          <div className="mb-4">
            <h2 className="text-sm font-semibold text-slate-100">Document Ingestion Trends</h2>
            <p className="text-xs text-slate-400">Indexed documents and generated chunks per day</p>
          </div>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.ingestionTrends} margin={{ top: 6, right: 12, left: -18, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                <XAxis dataKey="date" stroke="#64748B" fontSize={11} />
                <YAxis stroke="#64748B" fontSize={11} />
                <Tooltip contentStyle={{ backgroundColor: '#0F172A', border: '1px solid #334155', borderRadius: 8, fontSize: 12 }} />
                <Bar dataKey="documents" name="Documents" fill="#22D3EE" radius={[4, 4, 0, 0]} />
                <Bar dataKey="chunks" name="Chunks" fill="#8B5CF6" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>
      </section>

      {/* Secondary Charts Row */}
      <section className="grid md:grid-cols-2 xl:grid-cols-4 gap-5">
        <Panel className="p-5">
          <h2 className="text-sm font-semibold text-slate-100">Token Usage by Model</h2>
          <p className="text-xs text-slate-400 mb-3">Estimated input vs output tokens</p>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.tokenUsageByModel} layout="vertical" margin={{ left: 10, right: 10 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                <XAxis type="number" stroke="#64748B" fontSize={10} />
                <YAxis type="category" dataKey="model" stroke="#94A3B8" fontSize={10} width={96} />
                <Tooltip contentStyle={{ backgroundColor: '#0F172A', border: '1px solid #334155', borderRadius: 8, fontSize: 12 }} />
                <Bar dataKey="inputTokens" name="Input" stackId="a" fill="#22D3EE" />
                <Bar dataKey="outputTokens" name="Output" stackId="a" fill="#8B5CF6" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel className="p-5">
          <h2 className="text-sm font-semibold text-slate-100">Est. Cost by Department</h2>
          <p className="text-xs text-slate-400 mb-3">USD estimated demo allocation</p>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.costByDepartment} margin={{ left: -18, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                <XAxis dataKey="department" stroke="#64748B" fontSize={10} />
                <YAxis stroke="#64748B" fontSize={10} />
                <Tooltip contentStyle={{ backgroundColor: '#0F172A', border: '1px solid #334155', borderRadius: 8, fontSize: 12 }} />
                <Bar dataKey="costUsd" name="Est. USD" fill="#34D399" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel className="p-5">
          <h2 className="text-sm font-semibold text-slate-100">Knowledge Usage by Category</h2>
          <p className="text-xs text-slate-400 mb-3">Share of indexed queries (%)</p>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={data.usageByCategory} dataKey="value" nameKey="category" innerRadius={42} outerRadius={68} paddingAngle={3}>
                  {data.usageByCategory.map((_, i) => (
                    <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                  ))}
                </Pie>
                <Tooltip contentStyle={{ backgroundColor: '#0F172A', border: '1px solid #334155', borderRadius: 8, fontSize: 12 }} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel className="p-5">
          <h2 className="text-sm font-semibold text-slate-100">Response Quality Trends</h2>
          <p className="text-xs text-slate-400 mb-3">Heuristic evaluation scores (%)</p>
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={data.qualityTrends} margin={{ left: -18, right: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                <XAxis dataKey="run" stroke="#64748B" fontSize={10} />
                <YAxis stroke="#64748B" fontSize={10} domain={[50, 100]} />
                <Tooltip contentStyle={{ backgroundColor: '#0F172A', border: '1px solid #334155', borderRadius: 8, fontSize: 12 }} />
                <Line type="monotone" dataKey="groundedness" name="Groundedness" stroke="#22D3EE" strokeWidth={2} />
                <Line type="monotone" dataKey="citationAccuracy" name="Citation" stroke="#8B5CF6" strokeWidth={2} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </Panel>
      </section>

      {/* Operational Panels */}
      <section className="grid lg:grid-cols-3 gap-5">
        <Panel className="p-5 lg:col-span-2">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-100">Recent Documents</h2>
            <button
              type="button"
              onClick={() => navigate('/knowledge-base')}
              className="text-xs text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 cursor-pointer"
            >
              View all <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-3 font-medium">Title</th>
                  <th className="py-2 px-3 font-medium">Department</th>
                  <th className="py-2 px-3 font-medium">Status</th>
                  <th className="py-2 px-3 font-medium text-right">Chunks</th>
                  <th className="py-2 pl-3 font-medium text-right">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {data.recentDocuments.map((doc) => (
                  <tr key={doc.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-2.5 pr-3 font-medium text-slate-100">{doc.title}</td>
                    <td className="py-2.5 px-3 text-slate-400">{doc.department}</td>
                    <td className="py-2.5 px-3">
                      <StateLabel label={doc.processingStatus} tone={toneForStatus(doc.processingStatus)} />
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">{doc.chunkCount}</td>
                    <td className="py-2.5 pl-3 text-right font-mono tabular-nums text-slate-500">
                      {formatShortDate(doc.updatedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <Panel className="p-5">
          <h2 className="text-sm font-semibold text-slate-100 mb-3">Recommended Next Actions</h2>
          {data.recommendedActions.length === 0 ? (
            <div className="rounded-lg bg-[#0A101D] border border-dashed border-slate-800 p-5 text-center">
              <p className="text-xs font-medium text-slate-300">No recommended actions right now</p>
              <p className="text-xs text-slate-500 mt-1">
                Actions appear automatically when there are pending approvals, failed documents, or open findings in your authorized scope.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {data.recommendedActions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  onClick={() => navigate(act.route)}
                  className="w-full text-left p-3 rounded-lg bg-[#0A101D] border border-slate-800 hover:border-cyan-500/40 transition-colors cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-slate-100">{act.title}</span>
                    <StateLabel label={act.priority} tone={toneForRisk(act.priority)} />
                  </div>
                  <p className="text-xs text-slate-400 mt-1">{act.description}</p>
                </button>
              ))}
            </div>
          )}
        </Panel>
      </section>

      <section className="grid md:grid-cols-3 gap-5">
        <Panel className="p-5">
          <h2 className="text-sm font-semibold text-slate-100 mb-3">Most Queried Topics</h2>
          <ul className="divide-y divide-slate-800/60 text-xs">
            {data.topTopics.map((t) => (
              <li key={t.topic} className="py-2.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-slate-200 truncate">{t.topic}</p>
                  <p className="text-slate-500 truncate">{t.department}</p>
                </div>
                <span className="font-mono tabular-nums text-slate-300 shrink-0">{t.queries}</span>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel className="p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-100">Recent Governance Alerts</h2>
            <button type="button" onClick={() => navigate('/governance')} className="text-xs text-cyan-300 cursor-pointer">Open</button>
          </div>
          <ul className="divide-y divide-slate-800/60 text-xs">
            {data.recentAlerts.map((alert) => (
              <li key={alert.id} className="py-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-200 font-medium truncate">{alert.title}</span>
                  <StateLabel label={alert.riskLevel} tone={toneForRisk(alert.riskLevel)} />
                </div>
                <p className="text-slate-500">{alert.area} · {alert.status}</p>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel className="p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-100">Recent Agent Runs</h2>
            <button type="button" onClick={() => navigate('/agents')} className="text-xs text-cyan-300 cursor-pointer">Open</button>
          </div>
          <ul className="divide-y divide-slate-800/60 text-xs">
            {data.recentAgentExecutions.map((run) => (
              <li key={run.id} className="py-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-200 font-medium truncate">{run.agentName}</span>
                  <StateLabel label={run.status} tone={toneForStatus(run.status)} />
                </div>
                <p className="text-slate-400 truncate">{run.objective}</p>
              </li>
            ))}
          </ul>
        </Panel>
      </section>
    </div>
  );
}
