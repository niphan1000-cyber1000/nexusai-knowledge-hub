import { useEffect, useState, type FormEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Play, XCircle } from 'lucide-react';
import {
  DEPARTMENTS,
  type AgentDefinition,
  type AgentExecution,
  type AgentExecutionSummary,
  type AgentId,
  type Department,
  type DocumentRecord,
} from '../../shared/types';

function toExecutionSummary(run: AgentExecution): AgentExecutionSummary {
  return {
    id: run.id,
    agentId: run.agentId,
    agentName: run.agentName,
    ownerId: run.ownerId,
    department: run.department,
    objective: run.objective,
    targetDocumentId: run.targetDocumentId,
    status: run.status,
    mode: run.mode,
    isSimulated: run.isSimulated,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    durationMs: run.durationMs,
    stepsUsed: run.stepsUsed,
    maxSteps: run.maxSteps,
    failureReason: run.failureReason,
    severityEstimate: run.severityEstimate,
    pendingApprovalStatus: !run.pendingApproval ? 'None' : run.pendingApproval.decision ?? 'Pending',
    isDemoData: run.isDemoData,
  };
}
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';
import {
  PageHeader,
  Panel,
  StateLabel,
  formatDateTime,
  toneForRisk,
  toneForStatus,
} from '../components/ui/DataPrimitives';

export function AgentsPage() {
  const [agents, setAgents] = useState<AgentDefinition[]>([]);
  const [executions, setExecutions] = useState<AgentExecutionSummary[]>([]);
  const [runDetails, setRunDetails] = useState<Record<string, AgentExecution>>({});
  const [loadingRunDetail, setLoadingRunDetail] = useState(false);
  const [execTotal, setExecTotal] = useState(0);
  const [execHasMore, setExecHasMore] = useState(false);
  const [loadingMoreRuns, setLoadingMoreRuns] = useState(false);
  const [docs, setDocs] = useState<DocumentRecord[]>([]);
  const [docSearch, setDocSearch] = useState('');
  const [docTotal, setDocTotal] = useState(0);
  const [docHasMore, setDocHasMore] = useState(false);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [selectedDocOption, setSelectedDocOption] = useState<DocumentRecord | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<AgentId>('it-support');
  const [objective, setObjective] = useState('Analyze recurring VPN MFA timeout issues and draft an escalation checklist.');
  const [targetDocId, setTargetDocId] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState<Department | 'All'>('All');
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [decisionNote, setDecisionNote] = useState('');
  const { showToast, refreshContext, currentUser } = useAppContext();

  const DOC_PAGE_SIZE = 25;

  const loadTargetDocuments = async (query: string, offset: number, append: boolean) => {
    setLoadingDocs(true);
    try {
      const dRes = await api.getDocuments({
        q: query.trim() || undefined,
        limit: DOC_PAGE_SIZE,
        offset,
      });
      setDocs((prev) => {
        if (!append) return dRes.documents;
        const seen = new Set(prev.map((d) => d.id));
        return [...prev, ...dRes.documents.filter((d) => !seen.has(d.id))];
      });
      setDocTotal(dRes.total);
      setDocHasMore(dRes.hasMore);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load target documents.', 'error');
    } finally {
      setLoadingDocs(false);
    }
  };

  const loadRunDetail = async (runId: string) => {
    setActiveRunId(runId);
    setLoadingRunDetail(true);
    try {
      const res = await api.getAgentRun(runId);
      setRunDetails((prev) => ({ ...prev, [runId]: res.execution }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load agent execution detail.', 'error');
    } finally {
      setLoadingRunDetail(false);
    }
  };

  const load = async () => {
    setTargetDocId('');
    setSelectedDocOption(null);
    try {
      const aRes = await api.getAgents({ limit: 25, offset: 0 });
      setAgents(aRes.agents);
      setExecutions(aRes.executions);
      setExecTotal(aRes.total);
      setExecHasMore(aRes.hasMore);
      setRunDetails({});
      if (aRes.executions[0]) {
        await loadRunDetail(aRes.executions[0].id);
      } else {
        setActiveRunId(null);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load AI agents.', 'error');
    }
  };

  const handleLoadMoreRuns = async () => {
    if (loadingMoreRuns || !execHasMore) return;
    setLoadingMoreRuns(true);
    try {
      const aRes = await api.getAgents({ limit: 25, offset: executions.length });
      setExecutions((prev) => {
        const seen = new Set(prev.map((r) => r.id));
        const next = aRes.executions.filter((r) => !seen.has(r.id));
        return [...prev, ...next];
      });
      setExecTotal(aRes.total);
      setExecHasMore(aRes.hasMore);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load more executions.', 'error');
    } finally {
      setLoadingMoreRuns(false);
    }
  };

  useEffect(() => {
    void load();
  }, [currentUser?.id]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadTargetDocuments(docSearch, 0, false);
    }, docSearch.trim() ? 250 : 0);
    return () => clearTimeout(timer);
  }, [currentUser?.id, docSearch]);

  const handleRun = async (e: FormEvent) => {
    e.preventDefault();
    if (!objective.trim() || running) return;
    setRunning(true);
    try {
      const res = await api.runAgent({
        agentId: selectedAgentId,
        objective: objective.trim(),
        targetDocumentId: targetDocId || undefined,
        departmentFilter,
      });
      const summary = toExecutionSummary(res.execution);
      setRunDetails((prev) => ({ ...prev, [res.execution.id]: res.execution }));
      setExecutions((prev) => [summary, ...prev]);
      setExecTotal((prev) => prev + 1);
      setActiveRunId(res.execution.id);
      showToast(`Agent completed with status: ${res.execution.status}`, res.execution.status === 'Failed' ? 'error' : 'success');
      void refreshContext();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Agent run failed.', 'error');
    } finally {
      setRunning(false);
    }
  };

  const handleDecision = async (runId: string, decision: 'Approved' | 'Rejected') => {
    try {
      const res = await api.decideAgentApproval(runId, decision, decisionNote);
      const summary = toExecutionSummary(res.execution);
      setRunDetails((prev) => ({ ...prev, [runId]: res.execution }));
      setExecutions((prev) => prev.map((r) => (r.id === runId ? summary : r)));
      setDecisionNote('');
      showToast(`Pending action ${decision.toLowerCase()}.`, decision === 'Approved' ? 'success' : 'info');
      void refreshContext();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Approval update failed.', 'error');
    }
  };

  const handleCancel = async (runId: string) => {
    try {
      const res = await api.cancelAgentRun(runId);
      const summary = toExecutionSummary(res.execution);
      setRunDetails((prev) => ({ ...prev, [runId]: res.execution }));
      setExecutions((prev) => prev.map((r) => (r.id === runId ? summary : r)));
      showToast('Agent execution cancelled.', 'info');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Cancel failed.', 'error');
    }
  };

  const selectedDef = agents.find((a) => a.id === selectedAgentId);
  const activeRun = activeRunId ? runDetails[activeRunId] ?? null : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="AI Agents"
        subtitle="Bounded enterprise automation with strict tool allowlists, step budgets, and human-in-the-loop approval gates."
      />

      {/* Agent Selector Cards */}
      <section className="grid sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        {agents.map((ag) => (
          <button
            key={ag.id}
            type="button"
            onClick={() => setSelectedAgentId(ag.id)}
            className={`text-left rounded-xl p-4 border transition-colors cursor-pointer ${
              ag.id === selectedAgentId
                ? 'bg-violet-500/12 border-violet-500/40'
                : 'bg-[#0D1424] border-slate-800 hover:border-slate-700'
            }`}
          >
            <p className="text-sm font-semibold text-slate-100">{ag.name}</p>
            <p className="text-[11px] text-cyan-300 mt-0.5">{ag.category}</p>
            <p className="text-xs text-slate-400 mt-2 line-clamp-2">{ag.description}</p>
            <p className="text-[11px] font-mono text-slate-500 mt-3">
              Max {ag.maxSteps} steps · {ag.maxDurationSeconds}s limit
            </p>
          </button>
        ))}
      </section>

      <div className="grid lg:grid-cols-12 gap-5">
        {/* Run Launcher + History */}
        <div className="lg:col-span-5 space-y-5">
          <Panel className="p-5">
            <h2 className="text-sm font-semibold text-slate-100">Launch {selectedDef?.name ?? 'Agent'}</h2>
            {selectedDef && (
              <p className="text-xs text-slate-400 mt-1">{selectedDef.safetyNotice}</p>
            )}
            <form onSubmit={handleRun} className="mt-4 space-y-3 text-xs">
              <label className="block">
                <span className="text-slate-300 font-medium">Research or Task Objective</span>
                <textarea
                  required
                  rows={3}
                  value={objective}
                  onChange={(e) => setObjective(e.target.value)}
                  className="mt-1 w-full p-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                />
              </label>
              <div className="grid sm:grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-slate-300 font-medium">Department Scope</span>
                  <select
                    value={departmentFilter}
                    onChange={(e) => setDepartmentFilter(e.target.value as Department | 'All')}
                    className="mt-1 w-full h-9 px-2.5 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                  >
                    <option value="All">All Authorized</option>
                    {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                </label>
                <div className="block space-y-1.5">
                  <label htmlFor="agent-target-doc-search" className="text-slate-300 font-medium block">
                    Target Document (optional)
                  </label>
                  <input
                    id="agent-target-doc-search"
                    type="search"
                    value={docSearch}
                    onChange={(e) => setDocSearch(e.target.value)}
                    placeholder="Search document title..."
                    aria-label="Search target documents"
                    className="w-full h-8 px-2.5 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 placeholder:text-slate-500"
                  />
                  <select
                    aria-label="Target Document"
                    value={targetDocId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setTargetDocId(nextId);
                      const found = docs.find((d) => d.id === nextId) ?? null;
                      setSelectedDocOption(nextId ? found : null);
                    }}
                    className="w-full h-9 px-2.5 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                  >
                    <option value="">All matching docs</option>
                    {selectedDocOption && !docs.some((d) => d.id === selectedDocOption.id) && (
                      <option key={selectedDocOption.id} value={selectedDocOption.id}>
                        {selectedDocOption.title} (selected)
                      </option>
                    )}
                    {docs.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.title}
                      </option>
                    ))}
                  </select>
                  <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500">
                    <span>
                      {loadingDocs ? 'Searching...' : `Showing ${docs.length} of ${docTotal}`}
                    </span>
                    {docHasMore && (
                      <button
                        type="button"
                        disabled={loadingDocs}
                        onClick={() => void loadTargetDocuments(docSearch, docs.length, true)}
                        className="text-cyan-400 hover:text-cyan-300 disabled:opacity-50 cursor-pointer"
                      >
                        Load more
                      </button>
                    )}
                  </div>
                </div>
              </div>
              {selectedDef && (
                <div className="text-[11px] text-slate-400 bg-[#0A101D] border border-slate-800 rounded-lg p-2.5">
                  <span className="text-slate-300 font-medium">Allowlisted tools:</span>{' '}
                  <span className="font-mono">{selectedDef.allowedTools.join(', ')}</span>
                </div>
              )}
              <button
                type="submit"
                disabled={running}
                className="w-full h-10 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Play className="w-4 h-4" />
                {running ? 'Running bounded workflow...' : 'Run Agent'}
              </button>
            </form>
          </Panel>

          <Panel className="p-4">
            <h2 className="text-sm font-semibold text-slate-100 mb-3">Execution History ({execTotal || executions.length})</h2>
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {executions.map((run) => (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => void loadRunDetail(run.id)}
                  className={`w-full text-left p-3 rounded-lg border transition-colors cursor-pointer ${
                    activeRunId === run.id
                      ? 'bg-cyan-500/10 border-cyan-500/35'
                      : 'bg-[#0A101D] border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-slate-100 truncate">{run.agentName}</span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {run.hasRedactedEvidence && <StateLabel label="Redacted" tone="warning" />}
                      <StateLabel label={run.status} tone={toneForStatus(run.status)} />
                    </div>
                  </div>
                  <p className="text-xs text-slate-400 truncate mt-1">{run.objective}</p>
                  <p className="text-[10px] font-mono text-slate-500 mt-1">
                    {run.id} · {formatDateTime(run.startedAt)} · {run.isSimulated ? 'Simulated' : 'Live'}
                  </p>
                </button>
              ))}
              {execHasMore && (
                <button
                  type="button"
                  onClick={() => void handleLoadMoreRuns()}
                  disabled={loadingMoreRuns}
                  className="w-full py-2 rounded-lg border border-slate-800 hover:border-slate-600 text-[11px] text-slate-300 disabled:opacity-50 cursor-pointer"
                >
                  {loadingMoreRuns ? 'Loading...' : `Load more (${executions.length}/${execTotal})`}
                </button>
              )}
            </div>
          </Panel>
        </div>

        {/* Execution Inspector */}
        <Panel className="lg:col-span-7 p-5 space-y-5">
          {loadingRunDetail && !activeRun ? (
            <div className="h-48 rounded-xl bg-slate-800/30 animate-pulse" />
          ) : !activeRun ? (
            <p className="text-sm text-slate-400">Select or launch an agent execution to inspect its timeline.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-slate-800">
                <div>
                  <h2 className="text-base font-semibold text-slate-50">{activeRun.agentName}</h2>
                  <p className="text-xs text-slate-400 mt-1">{activeRun.objective}</p>
                  <p className="text-[11px] font-mono text-slate-500 mt-1.5">
                    {activeRun.id} · {activeRun.stepsUsed}/{activeRun.maxSteps} steps · {activeRun.durationMs} ms · {activeRun.isSimulated ? 'Simulated demo' : 'Live Gemini'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <StateLabel label={activeRun.status} tone={toneForStatus(activeRun.status)} />
                  {activeRun.status === 'Waiting for approval' && (
                    <button
                      type="button"
                      onClick={() => void handleCancel(activeRun.id)}
                      className="px-2.5 py-1 rounded-md border border-slate-700 text-xs text-slate-300 hover:text-white cursor-pointer"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>

              {/* Human Approval Gate */}
              {activeRun.pendingApproval && (
                <div className="rounded-xl border border-amber-600/40 bg-amber-950/20 p-4 space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-semibold text-amber-200">{activeRun.pendingApproval.actionTitle}</p>
                    <StateLabel label={activeRun.pendingApproval.riskLevel} tone={toneForRisk(activeRun.pendingApproval.riskLevel)} />
                  </div>
                  <p className="text-slate-300">{activeRun.pendingApproval.actionDescription}</p>
                  {activeRun.pendingApproval.decision ? (
                    <p className="text-emerald-300 font-medium">
                      {activeRun.pendingApproval.decision} by {activeRun.pendingApproval.decidedBy}
                      {activeRun.pendingApproval.decisionNote ? ` — "${activeRun.pendingApproval.decisionNote}"` : ''}
                    </p>
                  ) : (
                    <div className="space-y-2.5 pt-1">
                      <input
                        value={decisionNote}
                        onChange={(e) => setDecisionNote(e.target.value)}
                        placeholder="Optional operator review note..."
                        aria-label="Approval decision note"
                        className="w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleDecision(activeRun.id, 'Approved')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-medium cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" /> Approve Action
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDecision(activeRun.id, 'Rejected')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-600 text-white font-medium cursor-pointer"
                        >
                          <XCircle className="w-3.5 h-3.5" /> Reject
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Step Timeline */}
              <div>
                <h3 className="text-xs font-semibold text-slate-200 mb-3">Execution Timeline</h3>
                <ol className="space-y-2.5 border-l border-slate-800 pl-4 text-xs">
                  {activeRun.steps.map((st) => (
                    <li key={st.id} className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-100">
                          {st.stepNumber}. {st.stage} — {st.title}
                        </span>
                        <span className="font-mono text-slate-500 shrink-0">{st.durationMs}ms</span>
                      </div>
                      <p className="text-slate-400">{st.detail}</p>
                      {st.toolName && (
                        <p className="font-mono text-[11px] text-cyan-300">
                          Tool: {st.toolName} {st.toolOutputSummary ? `→ ${st.toolOutputSummary}` : ''}
                        </p>
                      )}
                    </li>
                  ))}
                </ol>
              </div>

              {/* Final Output */}
              <div>
                <h3 className="text-xs font-semibold text-slate-200 mb-2">Final Output</h3>
                <div className="rounded-lg border border-slate-800 bg-[#0A101D] p-4 nexus-markdown text-sm text-slate-200">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{activeRun.finalOutput}</ReactMarkdown>
                </div>
              </div>
            </>
          )}
        </Panel>
      </div>
    </div>
  );
}
