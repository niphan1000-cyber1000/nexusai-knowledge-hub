import { useEffect, useState } from 'react';
import { Download, Search } from 'lucide-react';
import type { AuditEvent } from '../../shared/types';
import { api } from '../services/api';
import {
  PageHeader,
  Panel,
  SideDrawer,
  StateLabel,
  formatDateTime,
  toneForRisk,
  toneForStatus,
} from '../components/ui/DataPrimitives';

const PAGE_SIZE = 50;

export function AuditLogsPage() {
  const [logs, setLogs] = useState<AuditEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [q, setQ] = useState('');
  const [resourceType, setResourceType] = useState('All');
  const [severity, setSeverity] = useState('All');
  const [outcome, setOutcome] = useState('All');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [selected, setSelected] = useState<AuditEvent | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const buildFilterParams = (offset = 0) => ({
    q,
    resourceType,
    severity,
    outcome,
    from: fromDate ? new Date(`${fromDate}T00:00:00`).toISOString() : undefined,
    to: toDate ? new Date(`${toDate}T23:59:59.999`).toISOString() : undefined,
    limit: PAGE_SIZE,
    offset,
  });

  const load = async (append = false) => {
    setErrorMsg(null);
    if (append) setLoadingMore(true);
    try {
      const nextOffset = append ? logs.length : 0;
      const res = await api.getAuditLogs(buildFilterParams(nextOffset));
      setLogs((prev) => (append ? [...prev, ...res.logs] : res.logs));
      setTotal(res.total);
      setHasMore(res.hasMore);
    } catch (err) {
      if (!append) setLogs([]);
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load audit logs.');
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    void load(false);
  }, [resourceType, severity, outcome, fromDate, toDate]);

  const exportCsv = () => {
    const header = 'EventID,Timestamp,Actor,Role,Action,ResourceType,ResourceID,Severity,Outcome,CorrelationID';
    const rows = logs.map((l) =>
      [l.id, l.timestamp, l.actor, l.actorRole, l.action, l.resourceType, l.resourceId, l.severity, l.outcome, l.correlationId]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(','),
    );
    const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'nexusai-audit-logs.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  if (errorMsg) {
    return (
      <div className="space-y-6">
        <PageHeader title="Audit Logs" subtitle="Audit logs are restricted to Platform Administrators and Security Auditors." />
        <Panel className="p-6 text-sm text-amber-200 border-amber-700/50 bg-amber-950/20">{errorMsg}</Panel>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Audit Logs"
        subtitle="Sanitized, full-history searchable record of administrative actions, authentication, ingestion, agent approvals, and guardrail events."
        actions={
          <button
            type="button"
            onClick={exportCsv}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0D1424] border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-100 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" /> Export CSV
          </button>
        }
      />

      <div className="flex flex-wrap gap-2.5 items-center">
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void load(false)}
            placeholder="Search actor, action, resource, metadata..."
            aria-label="Search audit logs"
            className="w-full h-9 pl-9 pr-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-100"
          />
        </div>
        <select value={resourceType} onChange={(e) => setResourceType(e.target.value)} aria-label="Resource filter" className="h-9 px-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200">
          <option value="All">All Resources</option>
          <option value="Auth">Auth</option>
          <option value="Document">Document</option>
          <option value="KnowledgeBase">KnowledgeBase</option>
          <option value="Conversation">Conversation</option>
          <option value="Search">Search</option>
          <option value="AgentExecution">AgentExecution</option>
          <option value="GovernanceFinding">GovernanceFinding</option>
          <option value="EvaluationRun">EvaluationRun</option>
          <option value="Settings">Settings</option>
        </select>
        <select value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Severity filter" className="h-9 px-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200">
          <option value="All">All Severities</option>
          <option value="Informational">Informational</option>
          <option value="Low">Low</option>
          <option value="Medium">Medium</option>
          <option value="High">High</option>
          <option value="Critical">Critical</option>
        </select>
        <select value={outcome} onChange={(e) => setOutcome(e.target.value)} aria-label="Outcome filter" className="h-9 px-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200">
          <option value="All">All Outcomes</option>
          <option value="Success">Success</option>
          <option value="Denied">Denied</option>
          <option value="Failed">Failed</option>
          <option value="Pending">Pending</option>
        </select>
        <input
          type="date"
          value={fromDate}
          onChange={(e) => setFromDate(e.target.value)}
          aria-label="From date"
          className="h-9 px-2.5 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200"
        />
        <input
          type="date"
          value={toDate}
          onChange={(e) => setToDate(e.target.value)}
          aria-label="To date"
          className="h-9 px-2.5 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200"
        />
        <button type="button" onClick={() => void load(false)} className="h-9 px-3.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-100 cursor-pointer">
          Apply
        </button>
      </div>

      <div className="flex items-center justify-between text-xs text-slate-400 px-1">
        <span>
          Showing <strong className="font-mono text-slate-200">{logs.length}</strong> of{' '}
          <strong className="font-mono text-slate-200">{total}</strong> matching events
        </span>
      </div>

      <Panel className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#0A101D] text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-2.5 px-4 font-medium">Timestamp</th>
                <th className="py-2.5 px-3 font-medium">Actor</th>
                <th className="py-2.5 px-3 font-medium">Action</th>
                <th className="py-2.5 px-3 font-medium">Resource</th>
                <th className="py-2.5 px-3 font-medium">Severity</th>
                <th className="py-2.5 px-3 font-medium">Outcome</th>
                <th className="py-2.5 px-4 font-medium text-right">Correlation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {logs.map((l) => (
                <tr key={l.id} onClick={() => setSelected(l)} className="hover:bg-slate-800/35 cursor-pointer">
                  <td className="py-2.5 px-4 font-mono tabular-nums text-slate-400 whitespace-nowrap">{formatDateTime(l.timestamp)}</td>
                  <td className="py-2.5 px-3 text-slate-200">{l.actor}</td>
                  <td className="py-2.5 px-3 font-mono text-cyan-300">{l.action}</td>
                  <td className="py-2.5 px-3 text-slate-400">{l.resourceType} · {l.resourceId}</td>
                  <td className="py-2.5 px-3"><StateLabel label={l.severity} tone={toneForRisk(l.severity)} /></td>
                  <td className="py-2.5 px-3"><StateLabel label={l.outcome} tone={toneForStatus(l.outcome)} /></td>
                  <td className="py-2.5 px-4 text-right font-mono text-slate-500">{l.correlationId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      {hasMore && (
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={loadingMore}
            className="px-5 py-2 rounded-lg bg-[#0D1424] border border-slate-700 hover:border-cyan-500/50 text-xs font-medium text-slate-200 cursor-pointer disabled:opacity-50"
          >
            {loadingMore ? 'Loading more...' : `Load More (${total - logs.length} remaining)`}
          </button>
        </div>
      )}

      <SideDrawer
        open={Boolean(selected)}
        title={`Audit Event ${selected?.id ?? ''}`}
        subtitle={selected?.action}
        onClose={() => setSelected(null)}
      >
        {selected && (
          <div className="space-y-4 text-xs">
            <dl className="space-y-2 rounded-lg bg-[#0A101D] border border-slate-800 p-3.5">
              <div className="flex justify-between"><dt className="text-slate-400">Actor</dt><dd className="text-slate-100">{selected.actor}</dd></div>
              <div className="flex justify-between"><dt className="text-slate-400">Role</dt><dd className="text-slate-200">{selected.actorRole}</dd></div>
              <div className="flex justify-between"><dt className="text-slate-400">Resource</dt><dd className="font-mono text-slate-200">{selected.resourceType}:{selected.resourceId}</dd></div>
              <div className="flex justify-between"><dt className="text-slate-400">Correlation ID</dt><dd className="font-mono text-cyan-300">{selected.correlationId}</dd></div>
            </dl>
            <div>
              <p className="font-semibold text-slate-200 mb-2">Sanitized Metadata</p>
              <pre className="rounded-lg bg-[#060A12] border border-slate-800 p-3 font-mono text-[11px] text-slate-300 overflow-x-auto">
                {JSON.stringify(selected.sanitizedMetadata, null, 2)}
              </pre>
            </div>
          </div>
        )}
      </SideDrawer>
    </div>
  );
}
