import { useEffect, useState, type DragEvent, type FormEvent } from 'react';
import {
  FileText,
  Grid2x2,
  List,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  DEPARTMENTS,
  type DataClassification,
  type Department,
  type DocumentChunk,
  type DocumentRecord,
  type KnowledgeBase,
} from '../../shared/types';
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';
import {
  EmptyState,
  ModalDialog,
  PageHeader,
  Panel,
  SideDrawer,
  StateLabel,
  formatBytes,
  formatShortDate,
  toneForStatus,
} from '../components/ui/DataPrimitives';

const CLASSIFICATIONS: DataClassification[] = ['Public', 'Internal', 'Confidential', 'Restricted'];

export function KnowledgeBasePage() {
  const [kbs, setKbs] = useState<KnowledgeBase[]>([]);
  const [docs, setDocs] = useState<DocumentRecord[]>([]);
  const [docTotal, setDocTotal] = useState<number>(0);
  const [docHasMore, setDocHasMore] = useState<boolean>(false);
  const [loadingMoreDocs, setLoadingMoreDocs] = useState<boolean>(false);
  const [selectedKb, setSelectedKb] = useState<string>('all');
  const [departmentFilter, setDepartmentFilter] = useState<string>('All');
  const [statusFilter, setStatusFilter] = useState<string>('All');
  const [searchTerm, setSearchTerm] = useState('');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');
  const [loading, setLoading] = useState(true);

  const [kbModalOpen, setKbModalOpen] = useState(false);
  const [kbForm, setKbForm] = useState({
    name: '',
    description: '',
    department: 'Information Technology' as Department,
    classification: 'Internal' as DataClassification,
    owner: 'Knowledge Operations',
  });

  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadForm, setUploadForm] = useState({
    knowledgeBaseId: '',
    title: '',
    description: '',
    department: 'Information Technology' as Department,
    category: 'Policy',
    tags: '',
    classification: 'Internal' as DataClassification,
    fileName: 'new-policy.md',
    content: '',
  });
  const [selectedBinaryFile, setSelectedBinaryFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [detailDoc, setDetailDoc] = useState<DocumentRecord | null>(null);
  const [detailChunks, setDetailChunks] = useState<Array<Omit<DocumentChunk, 'embedding'>>>([]);

  const { currentUser, showToast, refreshContext, workspaceDefaults } = useAppContext();

  const loadAll = async () => {
    setLoading(true);
    try {
      const [kbRes, docRes] = await Promise.all([
        api.getKnowledgeBases(),
        api.getDocuments({
          knowledgeBaseId: selectedKb,
          department: departmentFilter,
          status: statusFilter,
          q: searchTerm,
          limit: 25,
          offset: 0,
        }),
      ]);
      setKbs(kbRes.knowledgeBases);
      setDocs(docRes.documents);
      setDocTotal(docRes.total);
      setDocHasMore(docRes.hasMore);
      if (!uploadForm.knowledgeBaseId && kbRes.knowledgeBases[0]) {
        setUploadForm((f) => ({ ...f, knowledgeBaseId: kbRes.knowledgeBases[0].id }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load knowledge base.', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleLoadMoreDocs = async () => {
    if (loadingMoreDocs || !docHasMore) return;
    setLoadingMoreDocs(true);
    try {
      const docRes = await api.getDocuments({
        knowledgeBaseId: selectedKb,
        department: departmentFilter,
        status: statusFilter,
        q: searchTerm,
        limit: 25,
        offset: docs.length,
      });
      setDocs((prev) => {
        const seen = new Set(prev.map((d) => d.id));
        const next = docRes.documents.filter((d) => !seen.has(d.id));
        return [...prev, ...next];
      });
      setDocTotal(docRes.total);
      setDocHasMore(docRes.hasMore);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load more documents.', 'error');
    } finally {
      setLoadingMoreDocs(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [selectedKb, departmentFilter, statusFilter, currentUser?.id]);

  const handleCreateKb = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await api.createKnowledgeBase(kbForm);
      setKbModalOpen(false);
      setKbForm({ name: '', description: '', department: 'Information Technology', classification: 'Internal', owner: 'Knowledge Operations' });
      showToast('Knowledge base created.', 'success');
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create knowledge base.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteKb = async (kb: KnowledgeBase) => {
    try {
      await api.deleteKnowledgeBase(kb.id);
      if (selectedKb === kb.id) setSelectedKb('all');
      showToast(`Deleted "${kb.name}".`, 'info');
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to delete knowledge base.', 'error');
    }
  };

  const readBrowserFile = (file: File) => {
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    const titleGuess = file.name.replace(/\.[^/.]+$/, '').replace(/[-_]+/g, ' ');
    const maxMb = workspaceDefaults?.maxDocumentSizeMb ?? 10;
    if (file.size > maxMb * 1024 * 1024) {
      showToast(
        `File "${file.name}" (${formatBytes(file.size)}) exceeds the ${maxMb} MB workspace limit.`,
        'error',
      );
    }
    if (ext === 'pdf' || ext === 'docx') {
      setSelectedBinaryFile(file);
      setUploadForm((f) => ({
        ...f,
        title: f.title || titleGuess,
        fileName: file.name,
        content: '',
      }));
      showToast(`Selected ${file.name} (${formatBytes(file.size)}) for server-side ${ext.toUpperCase()} text extraction.`, 'info');
      return;
    }
    setSelectedBinaryFile(null);
    const reader = new FileReader();
    reader.onload = () => {
      setUploadForm((f) => ({
        ...f,
        title: f.title || titleGuess,
        fileName: file.name,
        content: typeof reader.result === 'string' ? reader.result : '',
      }));
    };
    reader.readAsText(file);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      setUploadModalOpen(true);
      readBrowserFile(file);
    }
  };

  const handleUploadSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const targetKbId = uploadForm.knowledgeBaseId || kbs[0]?.id || '';
      const bytes = selectedBinaryFile
        ? Math.max(1, selectedBinaryFile.size)
        : Math.max(12, new TextEncoder().encode(uploadForm.content || 'empty').length);
      const res = await api.uploadDocument({
        knowledgeBaseId: targetKbId,
        title: uploadForm.title,
        description: uploadForm.description,
        department: uploadForm.department,
        category: uploadForm.category,
        tags: uploadForm.tags.split(',').map((t) => t.trim()).filter(Boolean),
        owner: currentUser?.name ?? 'Apex User',
        classification: uploadForm.classification,
        fileName: uploadForm.fileName,
        fileSizeBytes: bytes,
        content: uploadForm.content,
        file: selectedBinaryFile,
      });
      setUploadModalOpen(false);
      setSelectedBinaryFile(null);
      showToast(`Document "${res.document.title}" indexed (${res.document.chunkCount} chunks).`, 'success');
      await loadAll();
      void refreshContext();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Document ingestion failed.', 'error');
      await loadAll();
    } finally {
      setSubmitting(false);
    }
  };

  const openDocDetail = async (doc: DocumentRecord) => {
    try {
      const res = await api.getDocumentDetail(doc.id);
      setDetailDoc(res.document);
      setDetailChunks(res.chunks);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Cannot inspect document.', 'error');
    }
  };

  const handleReindex = async (docId: string) => {
    try {
      const res = await api.reindexDocument(docId);
      setDetailDoc(res.document);
      if (detailDoc?.id === docId) {
        const detail = await api.getDocumentDetail(docId);
        setDetailDoc(detail.document);
        setDetailChunks(detail.chunks);
      }
      showToast('Document re-indexed successfully.', 'success');
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Re-index failed.', 'error');
    }
  };

  const handleDeleteDoc = async (docId: string, title: string) => {
    try {
      await api.deleteDocument(docId);
      if (detailDoc?.id === docId) setDetailDoc(null);
      showToast(`Deleted "${title}".`, 'info');
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Delete failed.', 'error');
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Knowledge Base"
        subtitle="Manage enterprise collections, upload supported documents (PDF, DOCX, TXT, MD, CSV, JSON), and inspect ingestion pipeline stages."
        actions={
          <>
            <button
              type="button"
              onClick={() => setKbModalOpen(true)}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#0D1424] border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New Knowledge Base
            </button>
            <button
              type="button"
              onClick={() => setUploadModalOpen(true)}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Upload Document
            </button>
          </>
        }
      />

      {/* Drag & Drop Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={`rounded-xl border border-dashed p-5 flex flex-col sm:flex-row items-center justify-between gap-4 transition-colors ${
          dragging ? 'border-cyan-400 bg-cyan-500/10' : 'border-slate-800 bg-[#0A101D]'
        }`}
      >
        <div className="flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center text-cyan-300 shrink-0">
            <Upload className="w-5 h-5" />
          </div>
          <div>
            <p className="text-sm font-medium text-slate-100">Drag and drop enterprise files to ingest</p>
            <p className="text-xs text-slate-400">
              Supported server-side parsers: PDF (with page numbers), DOCX, TXT, MD, CSV, JSON (max {workspaceDefaults?.maxDocumentSizeMb ?? 10} MB).
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setUploadModalOpen(true)}
          className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Browse or Paste
        </button>
      </div>

      {/* Knowledge Base Cards */}
      <section aria-label="Knowledge base collections" className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
        <button
          type="button"
          onClick={() => setSelectedKb('all')}
          className={`text-left rounded-xl p-4 border transition-colors cursor-pointer ${
            selectedKb === 'all'
              ? 'bg-cyan-500/10 border-cyan-500/40'
              : 'bg-[#0D1424] border-slate-800/80 hover:border-slate-700'
          }`}
        >
          <p className="text-sm font-semibold text-slate-100">All Collections</p>
          <p className="mt-1 text-xs text-slate-400">{kbs.length} knowledge bases</p>
          <p className="mt-3 text-xs font-mono tabular-nums text-cyan-300">
            {kbs.reduce((s, k) => s + k.documentCount, 0)} docs · {kbs.reduce((s, k) => s + k.chunkCount, 0)} chunks
          </p>
        </button>
        {kbs.map((kb) => (
          <div
            key={kb.id}
            className={`rounded-xl p-4 border transition-colors flex flex-col justify-between ${
              selectedKb === kb.id
                ? 'bg-cyan-500/10 border-cyan-500/40'
                : 'bg-[#0D1424] border-slate-800/80 hover:border-slate-700'
            }`}
          >
            <button type="button" onClick={() => setSelectedKb(kb.id)} className="text-left cursor-pointer">
              <p className="text-sm font-semibold text-slate-100">{kb.name}</p>
              <p className="mt-1 text-xs text-slate-400">{kb.department} · {kb.classification}</p>
            </button>
            <div className="mt-3 flex items-center justify-between gap-2 text-xs">
              <span className="font-mono tabular-nums text-slate-300">
                {kb.documentCount} {kb.documentCount === 1 ? 'doc' : 'docs'} · {kb.chunkCount} {kb.chunkCount === 1 ? 'chunk' : 'chunks'}
              </span>
              <button
                type="button"
                aria-label={`Delete knowledge base ${kb.name}`}
                onClick={() => void handleDeleteKb(kb)}
                className="text-slate-500 hover:text-rose-300 p-1 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        ))}
      </section>

      {/* Filters & View Toggle */}
      <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
        <div className="flex flex-wrap items-center gap-2.5 flex-1">
          <div className="relative flex-1 min-w-[200px] max-w-xs">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void loadAll()}
              placeholder="Filter documents..."
              aria-label="Filter documents"
              className="w-full h-9 pl-9 pr-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-cyan-500/60"
            />
          </div>
          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            aria-label="Filter by department"
            className="h-9 px-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60"
          >
            <option value="All">All Departments</option>
            {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by status"
            className="h-9 px-3 rounded-lg bg-[#0D1424] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-cyan-500/60"
          >
            <option value="All">All Statuses</option>
            <option value="Indexed">Indexed</option>
            <option value="Failed">Failed</option>
            <option value="Uploaded">Uploaded</option>
          </select>
        </div>

        <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0D1424] border border-slate-800 shrink-0 self-start">
          <button
            type="button"
            onClick={() => setViewMode('list')}
            aria-label="List view"
            className={`p-1.5 rounded-md cursor-pointer ${viewMode === 'list' ? 'bg-slate-800 text-cyan-300' : 'text-slate-400'}`}
          >
            <List className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setViewMode('grid')}
            aria-label="Grid view"
            className={`p-1.5 rounded-md cursor-pointer ${viewMode === 'grid' ? 'bg-slate-800 text-cyan-300' : 'text-slate-400'}`}
          >
            <Grid2x2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Document List / Grid */}
      {loading ? (
        <div className="h-56 rounded-xl bg-slate-800/30 animate-pulse" />
      ) : docs.length === 0 ? (
        <EmptyState
          title="No documents match your authorized filters"
          description="Upload a PDF, DOCX, TXT, MD, CSV, or JSON document, or switch simulated identity if your role restricts access."
          action={
            <button
              type="button"
              onClick={() => setUploadModalOpen(true)}
              className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white cursor-pointer"
            >
              Upload Document
            </button>
          }
        />
      ) : viewMode === 'list' ? (
        <Panel className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#0A101D] text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-3 px-4 font-medium">Document</th>
                  <th className="py-3 px-3 font-medium">Department · Classification</th>
                  <th className="py-3 px-3 font-medium">Status</th>
                  <th className="py-3 px-3 font-medium text-right">Chunks</th>
                  <th className="py-3 px-3 font-medium text-right">Size</th>
                  <th className="py-3 px-3 font-medium text-right">Updated</th>
                  <th className="py-3 px-4 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {docs.map((doc) => (
                  <tr key={doc.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-3 px-4">
                      <button
                        type="button"
                        onClick={() => void openDocDetail(doc)}
                        className="text-left group cursor-pointer"
                      >
                        <p className="font-medium text-slate-100 group-hover:text-cyan-300 transition-colors">
                          {doc.title}
                        </p>
                        <p className="text-[11px] text-slate-500 mt-0.5">
                          {doc.sourceReference} · {doc.fileName} · {doc.version}
                        </p>
                      </button>
                    </td>
                    <td className="py-3 px-3 text-slate-400">
                      {doc.department} · {doc.classification}
                    </td>
                    <td className="py-3 px-3">
                      <StateLabel label={doc.processingStatus} tone={toneForStatus(doc.processingStatus)} />
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-300">{doc.chunkCount}</td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-400">{formatBytes(doc.fileSizeBytes)}</td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-slate-500">{formatShortDate(doc.updatedAt)}</td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        aria-label={`Re-index ${doc.title}`}
                        onClick={() => void handleReindex(doc.id)}
                        className="p-1.5 text-slate-400 hover:text-cyan-300 cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${doc.title}`}
                        onClick={() => void handleDeleteDoc(doc.id, doc.title)}
                        className="p-1.5 text-slate-400 hover:text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : (
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {docs.map((doc) => (
            <Panel key={doc.id} className="p-4 flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => void openDocDetail(doc)}
                    className="text-left text-sm font-semibold text-slate-100 hover:text-cyan-300 cursor-pointer flex items-center gap-2"
                  >
                    <FileText className="w-4 h-4 text-cyan-400 shrink-0" />
                    <span className="truncate">{doc.title}</span>
                  </button>
                  <StateLabel label={doc.processingStatus} tone={toneForStatus(doc.processingStatus)} />
                </div>
                <p className="text-xs text-slate-400 mt-1.5 line-clamp-2">{doc.description || doc.contentPreview}</p>
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-500 pt-2 border-t border-slate-800/70">
                <span>{doc.department} · {doc.classification}</span>
                <span className="font-mono tabular-nums">{doc.chunkCount} chunks</span>
              </div>
            </Panel>
          ))}
        </div>
      )}

      {!loading && docTotal > 0 && (
        <div className="flex items-center justify-between text-xs text-slate-400">
          <span>
            Showing {docs.length} of {docTotal} documents
          </span>
          {docHasMore && (
            <button
              type="button"
              onClick={() => void handleLoadMoreDocs()}
              disabled={loadingMoreDocs}
              className="px-3.5 py-1.5 rounded-lg bg-[#0D1424] border border-slate-700 hover:border-slate-500 text-slate-200 disabled:opacity-50 cursor-pointer"
            >
              {loadingMoreDocs ? 'Loading...' : 'Load more'}
            </button>
          )}
        </div>
      )}

      {/* Create KB Modal */}
      <ModalDialog open={kbModalOpen} title="Create Knowledge Base" onClose={() => setKbModalOpen(false)}>
        <form onSubmit={handleCreateKb} className="space-y-4 text-xs">
          <label className="block">
            <span className="text-slate-300 font-medium">Name</span>
            <input
              required
              value={kbForm.name}
              onChange={(e) => setKbForm({ ...kbForm, name: e.target.value })}
              className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
              placeholder="e.g., Security Runbooks"
            />
          </label>
          <label className="block">
            <span className="text-slate-300 font-medium">Description</span>
            <textarea
              required
              rows={3}
              value={kbForm.description}
              onChange={(e) => setKbForm({ ...kbForm, description: e.target.value })}
              className="mt-1 w-full p-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
              placeholder="Scope and intended department audience"
            />
          </label>
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-slate-300 font-medium">Department</span>
              <select
                value={kbForm.department}
                onChange={(e) => setKbForm({ ...kbForm, department: e.target.value as Department })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
              >
                {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-slate-300 font-medium">Classification</span>
              <select
                value={kbForm.classification}
                onChange={(e) => setKbForm({ ...kbForm, classification: e.target.value as DataClassification })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
              >
                {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setKbModalOpen(false)} className="px-4 py-2 rounded-lg bg-slate-800 text-slate-200 cursor-pointer">
              Cancel
            </button>
            <button type="submit" disabled={submitting} className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold cursor-pointer disabled:opacity-50">
              {submitting ? 'Creating...' : 'Create'}
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Upload Document Modal */}
      <ModalDialog open={uploadModalOpen} title="Upload & Ingest Document" onClose={() => setUploadModalOpen(false)} maxWidth="max-w-2xl">
        <form onSubmit={handleUploadSubmit} className="space-y-4 text-xs">
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-slate-300 font-medium">Knowledge Base</span>
              <select
                required
                value={uploadForm.knowledgeBaseId}
                onChange={(e) => setUploadForm({ ...uploadForm, knowledgeBaseId: e.target.value })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
              >
                {kbs.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-slate-300 font-medium">Choose File</span>
              <input
                type="file"
                accept=".txt,.md,.csv,.json,.pdf,.docx"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) readBrowserFile(f);
                }}
                className="mt-1 w-full text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-md file:border-0 file:bg-slate-800 file:text-slate-200 file:text-xs"
              />
            </label>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-slate-300 font-medium">Document Title</span>
              <input
                required
                value={uploadForm.title}
                onChange={(e) => setUploadForm({ ...uploadForm, title: e.target.value })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                placeholder="e.g., Zero Trust Architecture Guide"
              />
            </label>
            <label className="block">
              <span className="text-slate-300 font-medium">File Name (with extension)</span>
              <input
                required
                value={uploadForm.fileName}
                onChange={(e) => setUploadForm({ ...uploadForm, fileName: e.target.value })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono"
              />
            </label>
          </div>
          <div className="grid sm:grid-cols-3 gap-3">
            <label className="block">
              <span className="text-slate-300 font-medium">Department</span>
              <select
                value={uploadForm.department}
                onChange={(e) => setUploadForm({ ...uploadForm, department: e.target.value as Department })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
              >
                {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-slate-300 font-medium">Classification</span>
              <select
                value={uploadForm.classification}
                onChange={(e) => setUploadForm({ ...uploadForm, classification: e.target.value as DataClassification })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
              >
                {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-slate-300 font-medium">Tags (comma-separated)</span>
              <input
                value={uploadForm.tags}
                onChange={(e) => setUploadForm({ ...uploadForm, tags: e.target.value })}
                className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                placeholder="vpn, security"
              />
            </label>
          </div>
          {selectedBinaryFile ? (
            <div className="rounded-lg border border-cyan-500/40 bg-cyan-500/10 p-3 flex items-center justify-between gap-3">
              <div>
                <p className="font-medium text-cyan-200">Binary file attached: {selectedBinaryFile.name}</p>
                <p className="text-[11px] text-slate-300 mt-0.5">
                  Size: {formatBytes(selectedBinaryFile.size)} · Server will extract text{uploadForm.fileName.toLowerCase().endsWith('.pdf') ? ' and preserve PDF page numbers' : ''}.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedBinaryFile(null)}
                className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] cursor-pointer"
              >
                Clear
              </button>
            </div>
          ) : (
            <label className="block">
              <span className="text-slate-300 font-medium">Document Text Content (or select a PDF / DOCX file above)</span>
              <textarea
                rows={7}
                value={uploadForm.content}
                onChange={(e) => setUploadForm({ ...uploadForm, content: e.target.value })}
                className="mt-1 w-full p-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono text-[11px]"
                placeholder="Paste Markdown, TXT, CSV, or JSON text, or choose a PDF/DOCX file above for server-side extraction..."
              />
            </label>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => {
                setSelectedBinaryFile(null);
                setUploadModalOpen(false);
              }}
              className="px-4 py-2 rounded-lg bg-slate-800 text-slate-200 cursor-pointer"
            >
              Cancel
            </button>
            <button type="submit" disabled={submitting} className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold cursor-pointer disabled:opacity-50">
              {submitting ? 'Ingesting...' : 'Run Ingestion Pipeline'}
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Document Detail & Pipeline Drawer */}
      <SideDrawer
        open={Boolean(detailDoc)}
        title={detailDoc?.title ?? 'Document Detail'}
        subtitle={detailDoc ? `${detailDoc.sourceReference} · ${detailDoc.department} · ${detailDoc.classification}` : undefined}
        onClose={() => setDetailDoc(null)}
      >
        {detailDoc && (
          <div className="space-y-6 text-xs">
            <div className="grid grid-cols-2 gap-3 bg-[#0A101D] border border-slate-800 rounded-lg p-3.5">
              <div><p className="text-slate-500">File</p><p className="text-slate-200 font-mono mt-0.5 truncate">{detailDoc.fileName}</p></div>
              <div><p className="text-slate-500">Status</p><div className="mt-0.5"><StateLabel label={detailDoc.processingStatus} tone={toneForStatus(detailDoc.processingStatus)} /></div></div>
              <div><p className="text-slate-500">Chunks / Size</p><p className="text-slate-200 font-mono mt-0.5">{detailDoc.chunkCount} · {formatBytes(detailDoc.fileSizeBytes)}</p></div>
              <div><p className="text-slate-500">Owner / Version</p><p className="text-slate-200 mt-0.5">{detailDoc.owner} · {detailDoc.version}</p></div>
            </div>

            {detailDoc.errorMessage && (
              <div className="rounded-lg border border-rose-700/60 bg-rose-950/30 p-3 text-rose-200">
                <p className="font-semibold">Ingestion Failed</p>
                <p className="mt-1">{detailDoc.errorMessage}</p>
              </div>
            )}

            <div>
              <h3 className="text-xs font-semibold text-slate-200 mb-2.5">Ingestion Pipeline Stages</h3>
              <ol className="space-y-2 border-l border-slate-800 pl-3.5">
                {detailDoc.pipeline.map((st) => (
                  <li key={st.stage} className="space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-200">{st.stage}</span>
                      <StateLabel
                        label={st.status}
                        tone={st.status === 'completed' ? 'success' : st.status === 'failed' ? 'danger' : 'neutral'}
                      />
                    </div>
                    <p className="text-slate-400">{st.detail}</p>
                  </li>
                ))}
              </ol>
            </div>

            {detailChunks.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-slate-200 mb-2">Indexed Chunks ({detailChunks.length})</h3>
                <div className="space-y-2.5">
                  {detailChunks.map((c) => (
                    <div key={c.id} className="rounded-lg border border-slate-800 bg-[#0A101D] p-3">
                      <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1.5">
                        <span>
                          Chunk #{c.chunkIndex}
                          {c.pageNumber !== undefined ? ` · Page ${c.pageNumber}` : ''}
                          {` · ${c.section ?? 'Section'}`}
                        </span>
                        <span className="font-mono">{c.tokenEstimate} tok · {c.embeddingSource}</span>
                      </div>
                      <p className="text-slate-300 leading-relaxed whitespace-pre-wrap">{c.text}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </SideDrawer>
    </div>
  );
}
