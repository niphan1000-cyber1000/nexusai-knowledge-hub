import { useEffect, useState, type FormEvent } from 'react';
import { Download, Play, Plus } from 'lucide-react';
import type { Department, EvaluationDataset, EvaluationRun } from '../../shared/types';
import { DEPARTMENTS } from '../../shared/types';
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';
import {
  KpiCard,
  ModalDialog,
  PageHeader,
  Panel,
  StateLabel,
  formatDateTime,
} from '../components/ui/DataPrimitives';

export function EvaluationPage() {
  const [datasets, setDatasets] = useState<EvaluationDataset[]>([]);
  const [runs, setRuns] = useState<EvaluationRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>('');
  const [passThreshold, setPassThreshold] = useState(0.65);
  const [model, setModel] = useState('gemini-helium');
  const [running, setRunning] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [dsName, setDsName] = useState('');
  const [dsDesc, setDsDesc] = useState('');
  const [tcQuestion, setTcQuestion] = useState('');
  const [tcExpected, setTcExpected] = useState('');
  const [tcSource, setTcSource] = useState('VPN Troubleshooting Guide');
  const [tcDept, setTcDept] = useState<Department>('Information Technology');
  const { showToast, workspaceDefaults } = useAppContext();
  const [modelTouched, setModelTouched] = useState(false);

  useEffect(() => {
    if (workspaceDefaults?.defaultModel && !modelTouched) {
      setModel(workspaceDefaults.defaultModel);
    }
  }, [workspaceDefaults?.defaultModel, modelTouched]);

  const load = async () => {
    try {
      const res = await api.getEvaluations();
      setDatasets(res.datasets);
      setRuns(res.runs);
      if (!selectedDatasetId && res.datasets[0]) setSelectedDatasetId(res.datasets[0].id);
      if (!selectedRunId && res.runs[0]) setSelectedRunId(res.runs[0].id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load evaluations.', 'error');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const handleRunEval = async () => {
    if (!selectedDatasetId || running) return;
    setRunning(true);
    try {
      const res = await api.runEvaluation({ datasetId: selectedDatasetId, model, passThreshold });
      setRuns((prev) => [res.run, ...prev]);
      setSelectedRunId(res.run.id);
      showToast(`Evaluation completed: ${Math.round(res.run.passRate * 100)}% pass rate (heuristic method).`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Evaluation run failed.', 'error');
    } finally {
      setRunning(false);
    }
  };

  const handleCreateDataset = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const res = await api.createEvaluationDataset({
        name: dsName,
        description: dsDesc,
        knowledgeBaseId: 'all',
        testCases: [
          {
            question: tcQuestion,
            expectedAnswer: tcExpected,
            expectedSourceTitles: tcSource.split(',').map((s) => s.trim()).filter(Boolean),
            department: tcDept,
            category: 'Policy',
          },
        ],
      });
      setDatasets((prev) => [res.dataset, ...prev]);
      setSelectedDatasetId(res.dataset.id);
      setCreateOpen(false);
      setDsName('');
      setDsDesc('');
      setTcQuestion('');
      setTcExpected('');
      showToast('Evaluation dataset created.', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create dataset.', 'error');
    }
  };

  const handleExportDataset = (ds: EvaluationDataset) => {
    const blob = new Blob([JSON.stringify(ds, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${ds.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const activeRun = runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Model Evaluation"
        subtitle="Benchmark retrieval quality, groundedness, and citation accuracy. Heuristic lexical overlap metrics are transparently labeled and not independently audited."
        actions={
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0D1424] border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-100 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> New Dataset
          </button>
        }
      />

      {/* Run Controls */}
      <Panel className="p-4 flex flex-wrap items-end gap-3 text-xs">
        <label className="flex-1 min-w-[200px]">
          <span className="text-slate-400">Evaluation Dataset</span>
          <select
            value={selectedDatasetId}
            onChange={(e) => setSelectedDatasetId(e.target.value)}
            className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
          >
            {datasets.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.testCases.length} cases)</option>)}
          </select>
        </label>
        <label className="w-44">
          <span className="text-slate-400">Model Label</span>
          <select
            value={model}
            onChange={(e) => {
              setModelTouched(true);
              setModel(e.target.value);
            }}
            className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
          >
            <option value="gemini-helium">gemini-helium</option>
            <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite</option>
            <option value="gemini-4-neon">gemini-4-neon</option>
          </select>
        </label>
        <label className="w-36">
          <span className="text-slate-400">Pass Threshold ({Math.round(passThreshold * 100)}%)</span>
          <input type="range" min={0.3} max={0.95} step={0.05} value={passThreshold} onChange={(e) => setPassThreshold(Number(e.target.value))} className="mt-2.5 w-full accent-cyan-500" />
        </label>
        <button
          type="button"
          onClick={() => void handleRunEval()}
          disabled={running || !selectedDatasetId}
          className="h-9 px-5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <Play className="w-3.5 h-3.5" />
          {running ? 'Running...' : 'Run Evaluation'}
        </button>
      </Panel>

      {/* Aggregate KPIs */}
      {activeRun && (
        <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3.5">
          <KpiCard label="Pass rate" value={`${Math.round(activeRun.passRate * 100)}%`} meta={`${activeRun.passedCases}/${activeRun.totalCases} passed`} tone="emerald" />
          <KpiCard label="Groundedness" value={`${Math.round(activeRun.aggregate.groundedness * 100)}%`} meta="Heuristic overlap" tone="cyan" />
          <KpiCard label="Citation accuracy" value={`${Math.round(activeRun.aggregate.citationAccuracy * 100)}%`} meta="Expected source match" tone="violet" />
          <KpiCard label="Answer completeness" value={`${Math.round(activeRun.aggregate.answerCompleteness * 100)}%`} meta="Token recall vs expected" />
          <KpiCard label="Unsupported claim rate" value={`${Math.round(activeRun.aggregate.unsupportedClaimRate * 100)}%`} meta={`Est. $${activeRun.aggregate.totalEstimatedCostUsd.toFixed(5)}`} tone="amber" />
        </section>
      )}

      <div className="grid lg:grid-cols-12 gap-5">
        {/* History & Datasets */}
        <div className="lg:col-span-4 space-y-4">
          <Panel className="p-4">
            <h2 className="text-sm font-semibold text-slate-100 mb-3">Evaluation Runs</h2>
            <div className="space-y-2">
              {runs.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setSelectedRunId(r.id)}
                  className={`w-full text-left p-3 rounded-lg border text-xs cursor-pointer ${
                    activeRun?.id === r.id ? 'bg-cyan-500/10 border-cyan-500/35' : 'bg-[#0A101D] border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="flex justify-between gap-2">
                    <span className="font-medium text-slate-100 truncate">{r.datasetName}</span>
                    <span className="font-mono text-cyan-300 shrink-0">{Math.round(r.passRate * 100)}%</span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">{r.evaluationMethod} · {formatDateTime(r.completedAt)}</p>
                </button>
              ))}
            </div>
          </Panel>

          <Panel className="p-4">
            <h2 className="text-sm font-semibold text-slate-100 mb-3">Datasets</h2>
            <div className="space-y-2 text-xs">
              {datasets.map((d) => (
                <div key={d.id} className="p-3 rounded-lg bg-[#0A101D] border border-slate-800 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-100 truncate">{d.name}</p>
                    <p className="text-[11px] text-slate-500">{d.testCases.length} test cases</p>
                  </div>
                  <button
                    type="button"
                    aria-label={`Export dataset ${d.name}`}
                    onClick={() => handleExportDataset(d)}
                    className="p-1.5 text-slate-400 hover:text-cyan-300 cursor-pointer"
                  >
                    <Download className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          </Panel>
        </div>

        {/* Detailed Case Comparison */}
        <Panel className="lg:col-span-8 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-100">Test Case Results</h2>
            {activeRun && <span className="text-[11px] font-mono text-slate-400">{activeRun.evaluationMethod}</span>}
          </div>
          {activeRun?.results.map((tc) => (
            <div key={tc.testCaseId} className="rounded-lg border border-slate-800 bg-[#0A101D] p-4 space-y-2.5 text-xs">
              <div className="flex items-start justify-between gap-2">
                <p className="font-semibold text-slate-100">{tc.question}</p>
                <StateLabel label={tc.passed ? 'Pass' : 'Fail'} tone={tc.passed ? 'success' : 'danger'} />
              </div>
              <div className="grid md:grid-cols-2 gap-3">
                <div>
                  <p className="text-[11px] text-slate-500 mb-1">Expected Answer</p>
                  <p className="text-slate-300">{tc.expectedAnswer}</p>
                </div>
                <div>
                  <p className="text-[11px] text-slate-500 mb-1">Generated / Retrieved Answer</p>
                  <p className="text-slate-300">{tc.generatedAnswer}</p>
                </div>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] font-mono text-slate-400 pt-2 border-t border-slate-800/70">
                <span>Grounded: {Math.round(tc.groundedness * 100)}%</span>
                <span>Citation: {Math.round(tc.citationAccuracy * 100)}%</span>
                <span>Complete: {Math.round(tc.answerCompleteness * 100)}%</span>
                <span>Latency: {tc.latencyMs}ms</span>
              </div>
              {tc.failureReasons.length > 0 && (
                <p className="text-[11px] text-rose-300">Failure reason: {tc.failureReasons.join(' ')}</p>
              )}
            </div>
          ))}
        </Panel>
      </div>

      <ModalDialog open={createOpen} title="Create Evaluation Dataset" onClose={() => setCreateOpen(false)}>
        <form onSubmit={handleCreateDataset} className="space-y-3 text-xs">
          <label className="block"><span className="text-slate-300">Dataset Name</span><input required value={dsName} onChange={(e) => setDsName(e.target.value)} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100" /></label>
          <label className="block"><span className="text-slate-300">Description</span><input required value={dsDesc} onChange={(e) => setDsDesc(e.target.value)} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100" /></label>
          <label className="block"><span className="text-slate-300">Sample Question</span><input required value={tcQuestion} onChange={(e) => setTcQuestion(e.target.value)} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100" /></label>
          <label className="block"><span className="text-slate-300">Expected Answer</span><textarea required rows={2} value={tcExpected} onChange={(e) => setTcExpected(e.target.value)} className="mt-1 w-full p-2.5 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100" /></label>
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="block"><span className="text-slate-300">Expected Source Title</span><input required value={tcSource} onChange={(e) => setTcSource(e.target.value)} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100" /></label>
            <label className="block"><span className="text-slate-300">Department</span><select value={tcDept} onChange={(e) => setTcDept(e.target.value as Department)} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100">{DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setCreateOpen(false)} className="px-4 py-2 rounded-lg bg-slate-800 text-slate-200 cursor-pointer">Cancel</button>
            <button type="submit" className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold cursor-pointer">Create</button>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}
