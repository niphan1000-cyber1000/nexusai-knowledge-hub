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

export function AuditLogsPage() {
  const [logs, setLogs] = useState<AuditEvent[]>([]);
  const [q, setQ] = useState('');
  const [resourceType, setResourceType] = useState('All');
  const [severity, setSeverity] = useState('All');
  const [outcome, setOutcome] = useState('All');
  const [selected, setSelected] = useState<AuditEvent | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = async () => {
    setErrorMsg(null);
    try {
      const res = await api.getAuditLogs({ q, resourceType, severity, outcome });
      setLogs(res.logs);
    } catch (err) {
      setLogs([]);
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load audit logs.');
    }
  };

  useEffect(() => {
    void load();
  }, [resourceType, severity, outcome]);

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
        subtitle="Sanitized, searchable record of administrative actions, document ingestion, agent approvals, and guardrail events."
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
            onKeyDown={(e) => e.key === 'Enter' && void load()}
            placeholder="Search actor, action, resource, correlation ID..."
            aria-label="Search audit logs"
            className="w-full h-9 pl-9 pr-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-100"
          />
        </div>
        <select value={resourceType} onChange={(e) => setResourceType(e.target.value)} aria-label="Resource filter" className="h-9 px-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200">
          <option value="All">All Resources</option>
          <option value="Document">Document</option>
          <option value="KnowledgeBase">KnowledgeBase</option>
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
        <button type="button" onClick={() => void load()} className="h-9 px-3.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-100 cursor-pointer">
          Apply
        </button>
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
