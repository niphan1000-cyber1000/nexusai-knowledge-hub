import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, SlidersHorizontal } from 'lucide-react';
import {
  DEPARTMENTS,
  type DataClassification,
  type Department,
  type DocumentFileType,
  type RetrievalResult,
  type SearchMode,
} from '../../shared/types';
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';
import {
  EmptyState,
  PageHeader,
  Panel,
  SideDrawer,
  StateLabel,
  formatShortDate,
} from '../components/ui/DataPrimitives';

function highlightSnippet(text: string, query: string) {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 2)
    .slice(0, 6);
  if (terms.length === 0) return text;
  const regex = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  const parts = text.split(regex);
  return parts.map((p, idx) =>
    terms.includes(p.toLowerCase()) ? (
      <mark key={idx} className="bg-cyan-500/25 text-cyan-100 rounded px-0.5">{p}</mark>
    ) : (
      <span key={idx}>{p}</span>
    ),
  );
}

export function SemanticSearchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialQ = searchParams.get('q') ?? 'VPN MFA timeout escalation';
  const [query, setQuery] = useState(initialQ);
  const [mode, setMode] = useState<SearchMode>('hybrid');
  const [topK, setTopK] = useState(8);
  const [threshold, setThreshold] = useState(0.08);
  const [hybridWeight, setHybridWeight] = useState(0.55);
  const [rerankEnabled, setRerankEnabled] = useState(true);
  const [department, setDepartment] = useState<Department | 'All'>('All');
  const [classification, setClassification] = useState<DataClassification | 'All'>('All');
  const [fileType, setFileType] = useState<DocumentFileType | 'All'>('All');
  const [results, setResults] = useState<RetrievalResult[]>([]);
  const [meta, setMeta] = useState<{ latencyMs: number; isSimulatedVector: boolean; mode: SearchMode } | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<RetrievalResult | null>(null);
  const { showToast, currentUser, workspaceDefaults } = useAppContext();
  const [defaultsApplied, setDefaultsApplied] = useState(false);

  useEffect(() => {
    if (workspaceDefaults && !defaultsApplied) {
      setTopK(workspaceDefaults.topK);
      setThreshold(workspaceDefaults.similarityThreshold);
      setHybridWeight(workspaceDefaults.hybridWeight);
      setRerankEnabled(workspaceDefaults.rerankingEnabled);
      setDefaultsApplied(true);
    }
  }, [workspaceDefaults, defaultsApplied]);

  const runSearch = async (qText = query) => {
    const clean = qText.trim();
    if (!clean) return;
    setLoading(true);
    try {
      const res = await api.search({
        query: clean,
        mode,
        topK,
        similarityThreshold: threshold,
        hybridWeight,
        maxContextChars: workspaceDefaults?.maxContextChars ?? 9000,
        rerankEnabled,
        departments: department !== 'All' ? [department] : undefined,
        classifications: classification !== 'All' ? [classification] : undefined,
        fileTypes: fileType !== 'All' ? [fileType] : undefined,
      });
      setResults(res.results);
      setMeta({ latencyMs: res.latencyMs, isSimulatedVector: res.isSimulatedVector, mode: res.mode });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Search failed.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void runSearch(initialQ);
  }, [currentUser?.id]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSearchParams({ q: query });
    void runSearch(query);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Semantic Search"
        subtitle="Hybrid retrieval combining BM25 lexical matching and vector cosine similarity with configurable reranking."
      />

      {/* Search Bar & Mode Selector */}
      <Panel className="p-4 space-y-4">
        <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search enterprise policies, standards, or runbooks..."
              aria-label="Semantic search query"
              className="w-full h-11 pl-10 pr-4 rounded-lg bg-[#0A101D] border border-slate-700 text-sm text-slate-100 focus:outline-none focus:border-cyan-500/70"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="h-11 px-6 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-semibold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            {loading ? 'Searching...' : 'Search'}
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="inline-flex p-1 rounded-lg bg-[#0A101D] border border-slate-800">
            {(['hybrid', 'keyword', 'vector'] as SearchMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium capitalize transition-colors cursor-pointer ${
                  mode === m ? 'bg-slate-800 text-cyan-200' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {m}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select value={department} onChange={(e) => setDepartment(e.target.value as Department | 'All')} aria-label="Department filter" className="h-8 px-2.5 rounded-md bg-[#0A101D] border border-slate-800 text-slate-200">
              <option value="All">All Departments</option>
              {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <select value={classification} onChange={(e) => setClassification(e.target.value as DataClassification | 'All')} aria-label="Classification filter" className="h-8 px-2.5 rounded-md bg-[#0A101D] border border-slate-800 text-slate-200">
              <option value="All">All Classifications</option>
              <option value="Public">Public</option>
              <option value="Internal">Internal</option>
              <option value="Confidential">Confidential</option>
              <option value="Restricted">Restricted</option>
            </select>
            <select value={fileType} onChange={(e) => setFileType(e.target.value as DocumentFileType | 'All')} aria-label="File type filter" className="h-8 px-2.5 rounded-md bg-[#0A101D] border border-slate-800 text-slate-200">
              <option value="All">All Types</option>
              <option value="md">Markdown</option>
              <option value="txt">TXT</option>
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
            </select>
          </div>
        </div>
      </Panel>

      <div className="grid lg:grid-cols-12 gap-5">
        {/* Retrieval Config Rail */}
        <Panel className="lg:col-span-3 p-4 space-y-4 h-fit text-xs">
          <div className="flex items-center gap-2 text-slate-200 font-semibold pb-2 border-b border-slate-800">
            <SlidersHorizontal className="w-4 h-4 text-cyan-400" />
            Retrieval Parameters
          </div>
          <label className="block">
            <div className="flex justify-between text-slate-300 mb-1">
              <span>Top-K results</span>
              <span className="font-mono tabular-nums">{topK}</span>
            </div>
            <input type="range" min={1} max={20} value={topK} onChange={(e) => setTopK(Number(e.target.value))} className="w-full accent-cyan-500" />
          </label>
          <label className="block">
            <div className="flex justify-between text-slate-300 mb-1">
              <span>Similarity threshold</span>
              <span className="font-mono tabular-nums">{threshold.toFixed(2)}</span>
            </div>
            <input type="range" min={0} max={0.9} step={0.02} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} className="w-full accent-cyan-500" />
          </label>
          <label className="block">
            <div className="flex justify-between text-slate-300 mb-1">
              <span>Hybrid vector weight</span>
              <span className="font-mono tabular-nums">{hybridWeight.toFixed(2)}</span>
            </div>
            <input type="range" min={0} max={1} step={0.05} value={hybridWeight} onChange={(e) => setHybridWeight(Number(e.target.value))} className="w-full accent-violet-500" />
          </label>
          <label className="flex items-center justify-between gap-2 pt-1 cursor-pointer">
            <span className="text-slate-300">Lexical reranking</span>
            <input type="checkbox" checked={rerankEnabled} onChange={(e) => setRerankEnabled(e.target.checked)} className="accent-cyan-500 w-4 h-4" />
          </label>
          <button
            type="button"
            onClick={() => void runSearch(query)}
            className="w-full py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 font-medium cursor-pointer"
          >
            Apply Parameters
          </button>
        </Panel>

        {/* Results */}
        <div className="lg:col-span-9 space-y-3.5">
          {meta && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 px-1">
              <span>
                Showing <strong className="text-slate-200 font-mono">{results.length}</strong> authorized result(s) in{' '}
                <strong className="text-cyan-300 font-mono">{meta.latencyMs} ms</strong> · mode: {meta.mode}
              </span>
              {meta.isSimulatedVector && (
                <StateLabel label="Demo hash vectors active (not live Gemini pgvector)" tone="warning" />
              )}
            </div>
          )}

          {results.length === 0 ? (
            <EmptyState
              title="No matching knowledge chunks"
              description="Try lowering the similarity threshold, removing department filters, or switching between Hybrid and Keyword search."
            />
          ) : (
            results.map((r) => (
              <Panel key={r.chunkId} className="p-4 hover:border-slate-700 transition-colors">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
                  <div>
                    <button
                      type="button"
                      onClick={() => setSelected(r)}
                      className="text-left text-sm font-semibold text-slate-100 hover:text-cyan-300 cursor-pointer"
                    >
                      {r.documentTitle}
                    </button>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      {r.department} · {r.classification} · {r.fileType.toUpperCase()} · {r.sourceReference} · {formatShortDate(r.updatedAt)}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-mono tabular-nums text-cyan-300 font-semibold">{r.score.toFixed(3)}</p>
                    <p className="text-[10px] font-mono text-slate-500">{r.scoreMethod}</p>
                  </div>
                </div>
                <p className="mt-2.5 text-xs text-slate-300 leading-relaxed">
                  {highlightSnippet(r.snippet, query)}
                </p>
              </Panel>
            ))
          )}
        </div>
      </div>

      <SideDrawer
        open={Boolean(selected)}
        title={selected?.documentTitle ?? 'Result Preview'}
        subtitle={selected ? `${selected.sourceReference} · ${selected.section ?? 'Section'} · Score ${selected.score.toFixed(3)}` : undefined}
        onClose={() => setSelected(null)}
      >
        {selected && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-3 gap-2 bg-[#0A101D] border border-slate-800 rounded-lg p-3 font-mono tabular-nums">
              <div><p className="text-slate-500 text-[10px]">Keyword</p><p className="text-slate-200">{selected.keywordScore?.toFixed(3) ?? '—'}</p></div>
              <div><p className="text-slate-500 text-[10px]">Vector</p><p className="text-slate-200">{selected.vectorScore?.toFixed(3) ?? '—'}</p></div>
              <div><p className="text-slate-500 text-[10px]">Final</p><p className="text-cyan-300">{selected.score.toFixed(3)}</p></div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0A101D] p-4">
              <p className="text-slate-200 whitespace-pre-wrap leading-relaxed">{selected.fullText}</p>
            </div>
          </div>
        )}
      </SideDrawer>
    </div>
  );
}
