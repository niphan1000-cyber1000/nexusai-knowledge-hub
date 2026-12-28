import { useEffect, useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { AIRequestTrace } from '../../shared/types';
import { api } from '../services/api';
import {
  KpiCard,
  PageHeader,
  Panel,
  SideDrawer,
  StateLabel,
  formatDateTime,
  toneForStatus,
} from '../components/ui/DataPrimitives';

export function ObservabilityPage() {
  const [metrics, setMetrics] = useState<Awaited<ReturnType<typeof api.getObservabilityMetrics>> | null>(null);
  const [traces, setTraces] = useState<AIRequestTrace[]>([]);
  const [selectedTrace, setSelectedTrace] = useState<AIRequestTrace | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setErrorMsg(null);
    void Promise.all([api.getObservabilityMetrics(), api.getTraces()])
      .then(([m, t]) => {
        setMetrics(m);
        setTraces(t.traces);
      })
      .catch((err) => {
        setMetrics(null);
        setTraces([]);
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load observability data.');
      });
  }, []);

  if (errorMsg) {
    return (
      <div className="space-y-6">
        <PageHeader title="AI Observability" subtitle="Observability metrics and traces are restricted to authorized operations roles." />
        <Panel className="p-6 text-sm text-amber-200 border-amber-700/50 bg-amber-950/20">{errorMsg}</Panel>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="AI Observability"
        subtitle={metrics?.telemetryNotice ?? 'Session request traces, latency breakdowns, token usage, and privacy-conscious telemetry.'}
      />

      {metrics && (
        <>
          <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3.5">
            <KpiCard label="Total requests" value={metrics.totalRequests} meta={`${metrics.successfulRequests} succeeded`} />
            <KpiCard label="Error / block rate" value={`${Math.round(metrics.errorRate * 100)}%`} meta={`${metrics.failedRequests} non-2xx / blocked`} tone={metrics.errorRate > 0 ? 'amber' : 'emerald'} />
            <KpiCard label="Avg latency" value={`${metrics.avgLatencyMs} ms`} meta="End-to-end" tone="cyan" />
            <KpiCard label="Retrieval avg" value={`${metrics.avgRetrievalLatencyMs} ms`} meta="Auth + ranking" />
            <KpiCard label="Total tokens" value={metrics.totalTokens.toLocaleString()} meta={`In ${metrics.inputTokens} / Out ${metrics.outputTokens}`} />
            <KpiCard label="Est. cost" value={`$${metrics.estimatedCostUsd.toFixed(5)}`} meta="Configured pricing" tone="violet" />
          </section>

          <section className="grid lg:grid-cols-2 gap-5">
            <Panel className="p-5">
              <h2 className="text-sm font-semibold text-slate-100 mb-3">Model Usage Distribution</h2>
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={metrics.modelDistribution} margin={{ left: -18, right: 8 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#1E293B" />
                    <XAxis dataKey="model" stroke="#64748B" fontSize={11} />
                    <YAxis stroke="#64748B" fontSize={11} />
                    <Tooltip contentStyle={{ backgroundColor: '#0F172A', border: '1px solid #334155', borderRadius: 8, fontSize: 12 }} />
                    <Bar dataKey="count" name="Requests" fill="#22D3EE" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </Panel>

            <Panel className="p-5">
              <h2 className="text-sm font-semibold text-slate-100 mb-3">Configured Model Pricing (per 1M Tokens)</h2>
              <table className="w-full text-left text-xs">
                <thead className="text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2 font-medium">Model</th>
                    <th className="py-2 font-medium text-right">Input USD</th>
                    <th className="py-2 font-medium text-right">Output USD</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 font-mono tabular-nums">
                  {metrics.pricing.map((p) => (
                    <tr key={p.model}>
                      <td className="py-2.5 text-slate-200">{p.model}</td>
                      <td className="py-2.5 text-right text-slate-300">${p.inputPer1MTokensUsd.toFixed(3)}</td>
                      <td className="py-2.5 text-right text-slate-300">${p.outputPer1MTokensUsd.toFixed(3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-3 text-[11px] text-slate-500">
                Raw prompts and sensitive retrieved text are omitted from traces by default. Update pricing in Settings.
              </p>
            </Panel>
          </section>
        </>
      )}

      <Panel className="overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-100">Request Traces</h2>
          <span className="text-xs text-slate-500">{traces.length} recorded</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#0A101D] text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-2.5 px-4 font-medium">Request ID</th>
                <th className="py-2.5 px-3 font-medium">Operation</th>
                <th className="py-2.5 px-3 font-medium">Model</th>
                <th className="py-2.5 px-3 font-medium">Status</th>
                <th className="py-2.5 px-3 font-medium text-right">Latency</th>
                <th className="py-2.5 px-3 font-medium text-right">Tokens</th>
                <th className="py-2.5 px-3 font-medium">Usage Type</th>
                <th className="py-2.5 px-4 font-medium text-right">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {traces.map((t) => (
                <tr key={t.id} onClick={() => setSelectedTrace(t)} className="hover:bg-slate-800/40 cursor-pointer transition-colors">
                  <td className="py-2.5 px-4 font-mono text-cyan-300">{t.id}</td>
                  <td className="py-2.5 px-3 text-slate-200">{t.operationType}</td>
                  <td className="py-2.5 px-3 font-mono text-slate-400">{t.modelName}</td>
                  <td className="py-2.5 px-3"><StateLabel label={t.status} tone={toneForStatus(t.status)} /></td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">{t.totalLatencyMs} ms</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">{t.totalTokens}</td>
                  <td className="py-2.5 px-3 text-slate-500">{t.usageType}</td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">{formatDateTime(t.timestamp)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <SideDrawer
        open={Boolean(selectedTrace)}
        title={`Trace ${selectedTrace?.id ?? ''}`}
        subtitle={selectedTrace ? `${selectedTrace.operationType} · ${selectedTrace.modelName}` : undefined}
        onClose={() => setSelectedTrace(null)}
      >
        {selectedTrace && (
          <div className="space-y-4 text-xs">
            <dl className="grid grid-cols-2 gap-3 rounded-lg bg-[#0A101D] border border-slate-800 p-3.5 font-mono tabular-nums">
              <div><dt className="text-slate-500 text-[10px]">Total Latency</dt><dd className="text-cyan-300">{selectedTrace.totalLatencyMs} ms</dd></div>
              <div><dt className="text-slate-500 text-[10px]">Retrieval / Gen</dt><dd className="text-slate-200">{selectedTrace.retrievalDurationMs} / {selectedTrace.generationDurationMs} ms</dd></div>
              <div><dt className="text-slate-500 text-[10px]">Input / Output</dt><dd className="text-slate-200">{selectedTrace.inputTokens} / {selectedTrace.outputTokens}</dd></div>
              <div><dt className="text-slate-500 text-[10px]">Estimated Cost</dt><dd className="text-slate-200">${selectedTrace.estimatedCostUsd.toFixed(6)}</dd></div>
            </dl>
            {selectedTrace.errorSummary && (
              <div className="rounded-lg border border-rose-700/60 bg-rose-950/30 p-3 text-rose-200">
                {selectedTrace.errorSummary}
              </div>
            )}
            <div>
              <h3 className="font-semibold text-slate-200 mb-2">Processing Stages</h3>
              <div className="space-y-2">
                {selectedTrace.stages.map((st) => (
                  <div key={st.name} className="flex items-center justify-between bg-[#0A101D] border border-slate-800 rounded-lg px-3 py-2">
                    <span className="text-slate-200">{st.name}</span>
                    <span className="font-mono text-slate-400">{st.durationMs} ms · {st.status}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </SideDrawer>
    </div>
  );
}
