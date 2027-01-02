import { useEffect, useRef, useState, type FormEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Copy,
  Download,
  Plus,
  RotateCcw,
  Send,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import {
  DEPARTMENTS,
  type ChatMessage,
  type Conversation,
  type ConversationSummary,
  type Department,
  type KnowledgeBase,
  type SearchMode,
} from '../../shared/types';
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';
import { PageHeader, Panel, StateLabel, formatDateTime } from '../components/ui/DataPrimitives';

function toConversationSummary(conv: Conversation): ConversationSummary {
  return {
    id: conv.id,
    title: conv.title,
    ownerId: conv.ownerId,
    knowledgeBaseId: conv.knowledgeBaseId,
    departmentFilter: conv.departmentFilter,
    model: conv.model,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    messageCount: conv.messages.length,
    hasRedactedEvidence: conv.messages.some((m) => m.evidenceRedacted),
    isDemoData: conv.isDemoData,
  };
}

const SUGGESTED_QUESTIONS = [
  'How do employees fix VPN MFA timeout errors?',
  'What is the minimum password length and MFA rule?',
  'Who approves a $65,000 software procurement purchase?',
  'When must SSO access be revoked during offboarding?',
];

export function AssistantPage() {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationDetails, setConversationDetails] = useState<Record<string, Conversation>>({});
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [convTotal, setConvTotal] = useState(0);
  const [convHasMore, setConvHasMore] = useState(false);
  const [loadingMoreConvs, setLoadingMoreConvs] = useState(false);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [kbs, setKbs] = useState<KnowledgeBase[]>([]);
  const [kbId, setKbId] = useState<string>('all');
  const [departmentFilter, setDepartmentFilter] = useState<Department | 'All'>('All');
  const [model, setModel] = useState<string>('gemini-helium');
  const [searchMode, setSearchMode] = useState<SearchMode>('hybrid');
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [selectedMessage, setSelectedMessage] = useState<ChatMessage | null>(null);
  const [rightTab, setRightTab] = useState<'citations' | 'retrieval'>('citations');
  const [streamingText, setStreamingText] = useState<string>('');
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const userTouchedModelRef = useRef(false);
  const { showToast, currentUser, workspaceDefaults } = useAppContext();

  useEffect(() => {
    if (workspaceDefaults?.defaultModel && !userTouchedModelRef.current) {
      setModel(workspaceDefaults.defaultModel);
    }
  }, [workspaceDefaults?.defaultModel]);

  const loadConversationDetail = async (id: string, fallbackSummary?: ConversationSummary) => {
    setActiveConvId(id);
    if (fallbackSummary) {
      setKbId(fallbackSummary.knowledgeBaseId || 'all');
      setDepartmentFilter(fallbackSummary.departmentFilter || 'All');
      if (fallbackSummary.model) setModel(fallbackSummary.model);
    }
    setLoadingDetail(true);
    try {
      const res = await api.getConversation(id);
      const detail = res.conversation;
      setConversationDetails((prev) => ({ ...prev, [id]: detail }));
      setConversations((prev) =>
        prev.map((c) => (c.id === id ? toConversationSummary(detail) : c)),
      );
      setKbId(detail.knowledgeBaseId || 'all');
      setDepartmentFilter(detail.departmentFilter || 'All');
      if (detail.model) setModel(detail.model);
      const lastAssistant = [...detail.messages].reverse().find((m) => m.role === 'assistant');
      setSelectedMessage(lastAssistant ?? null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load conversation detail.', 'error');
    } finally {
      setLoadingDetail(false);
    }
  };

  const load = async () => {
    try {
      const [cRes, kbRes] = await Promise.all([
        api.getConversations({ limit: 25, offset: 0 }),
        api.getKnowledgeBases(),
      ]);
      setConversations(cRes.conversations);
      setConvTotal(cRes.total);
      setConvHasMore(cRes.hasMore);
      setConversationDetails({});
      setKbs(kbRes.knowledgeBases);
      if (cRes.conversations[0]) {
        await loadConversationDetail(cRes.conversations[0].id, cRes.conversations[0]);
      } else {
        setActiveConvId(null);
        setSelectedMessage(null);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load conversations.', 'error');
    }
  };

  const handleLoadMoreConversations = async () => {
    if (loadingMoreConvs || !convHasMore) return;
    setLoadingMoreConvs(true);
    try {
      const cRes = await api.getConversations({ limit: 25, offset: conversations.length });
      setConversations((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        const next = cRes.conversations.filter((c) => !seen.has(c.id));
        return [...prev, ...next];
      });
      setConvTotal(cRes.total);
      setConvHasMore(cRes.hasMore);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load more conversations.', 'error');
    } finally {
      setLoadingMoreConvs(false);
    }
  };

  useEffect(() => {
    void load();
  }, [currentUser?.id]);

  const activeConv = activeConvId ? conversationDetails[activeConvId] ?? null : null;

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeConv?.messages.length, sending, streamingText]);

  const handleNewConversation = async () => {
    try {
      const res = await api.createConversation('New Enterprise Query', kbId);
      const summary = toConversationSummary(res.conversation);
      setConversationDetails((prev) => ({ ...prev, [res.conversation.id]: res.conversation }));
      setConversations((prev) => [summary, ...prev]);
      setConvTotal((prev) => prev + 1);
      setActiveConvId(res.conversation.id);
      setSelectedMessage(null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create conversation.', 'error');
    }
  };

  const handleDeleteConversation = async (id: string) => {
    try {
      await api.deleteConversation(id);
      const next = conversations.filter((c) => c.id !== id);
      setConversations(next);
      setConvTotal((prev) => Math.max(0, prev - 1));
      setConversationDetails((prev) => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      if (activeConvId === id) {
        const nextConv = next[0] ?? null;
        if (nextConv) {
          await loadConversationDetail(nextConv.id, nextConv);
        } else {
          setActiveConvId(null);
          setSelectedMessage(null);
        }
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to delete conversation.', 'error');
    }
  };

  const sendQuery = async (text: string) => {
    const clean = text.trim();
    if (!clean || sending) return;
    setSending(true);
    setStreamingText('');
    setPrompt('');
    const payload = {
      conversationId: activeConvId ?? undefined,
      query: clean,
      knowledgeBaseId: kbId,
      departmentFilter,
      model,
      searchMode,
      topK: workspaceDefaults?.topK ?? 5,
    };
    try {
      const shouldStream = workspaceDefaults?.streamingEnabled !== false;
      const res = shouldStream
        ? await api.sendChatQueryStream(payload, (ev) => {
            if (ev.type === 'delta') {
              setStreamingText((prev) => prev + ev.text);
            }
          })
        : await api.sendChatQuery(payload);

      const summary = toConversationSummary(res.conversation);
      setConversationDetails((prev) => ({ ...prev, [res.conversation.id]: res.conversation }));
      setConversations((prev) => {
        const exists = prev.some((c) => c.id === res.conversation.id);
        if (!exists) {
          setConvTotal((t) => t + 1);
          return [summary, ...prev];
        }
        return prev.map((c) => (c.id === res.conversation.id ? summary : c));
      });
      setActiveConvId(res.conversation.id);
      setSelectedMessage(res.assistantMessage);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Assistant request failed.', 'error');
    } finally {
      setStreamingText('');
      setSending(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendQuery(prompt);
  };

  const handleCopy = async (content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      showToast('Response copied to clipboard.', 'success');
    } catch {
      showToast('Clipboard unavailable in this browser context.', 'error');
    }
  };

  const handleFeedback = async (msg: ChatMessage, fb: 'up' | 'down') => {
    if (!activeConv) return;
    try {
      const nextFb = msg.feedback === fb ? null : fb;
      await api.sendFeedback(activeConv.id, msg.id, nextFb);
      setConversationDetails((prev) => {
        const current = prev[activeConv.id];
        if (!current) return prev;
        return {
          ...prev,
          [activeConv.id]: {
            ...current,
            messages: current.messages.map((m) => (m.id === msg.id ? { ...m, feedback: nextFb } : m)),
          },
        };
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Feedback update failed.', 'error');
    }
  };

  const handleExport = async () => {
    if (!activeConv) return;
    try {
      const exported = await api.exportConversation(activeConv.id);
      const blob = new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${activeConv.id}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to export conversation.', 'error');
    }
  };

  const lastUserPrompt = activeConv ? [...activeConv.messages].reverse().find((m) => m.role === 'user')?.content : undefined;

  return (
    <div className="space-y-4">
      <PageHeader
        title="AI Assistant"
        subtitle="Grounded Enterprise RAG workspace. Citations are extracted strictly from authorized retrieved chunks."
        actions={
          <>
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={!activeConv}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#0D1424] border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-200 disabled:opacity-40 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export
            </button>
            <button
              type="button"
              onClick={() => void handleNewConversation()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New Chat
            </button>
          </>
        }
      />

      {/* 3-Pane RAG Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 min-h-[640px]">
        {/* Left: Conversation History */}
        <Panel className="xl:col-span-3 flex flex-col max-h-[680px]">
          <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
            <h2 className="text-xs font-semibold text-slate-200">Conversations</h2>
            <span className="text-[11px] font-mono text-slate-500">{convTotal || conversations.length}</span>
          </div>
          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {conversations.map((c) => (
              <div
                key={c.id}
                className={`group flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border transition-colors ${
                  c.id === activeConvId
                    ? 'bg-cyan-500/10 border-cyan-500/30 text-slate-100'
                    : 'border-transparent text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
                }`}
              >
                <button
                  type="button"
                  onClick={() => void loadConversationDetail(c.id, c)}
                  className="text-left min-w-0 flex-1 cursor-pointer"
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <p className="text-xs font-medium truncate">{c.title}</p>
                    {c.hasRedactedEvidence && <StateLabel label="Redacted" tone="warning" />}
                  </div>
                  <p className="text-[11px] text-slate-500 mt-0.5 truncate">
                    {c.messageCount} msgs · {formatDateTime(c.updatedAt)}
                  </p>
                </button>
                <button
                  type="button"
                  aria-label={`Delete conversation ${c.title}`}
                  onClick={() => void handleDeleteConversation(c.id)}
                  className="opacity-70 hover:opacity-100 text-slate-500 hover:text-rose-300 p-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
            {convHasMore && (
              <button
                type="button"
                onClick={() => void handleLoadMoreConversations()}
                disabled={loadingMoreConvs}
                className="w-full py-2 mt-1 rounded-lg border border-slate-800 hover:border-slate-600 text-[11px] text-slate-300 disabled:opacity-50 cursor-pointer"
              >
                {loadingMoreConvs ? 'Loading...' : `Load more (${conversations.length}/${convTotal})`}
              </button>
            )}
          </div>

          {/* Model & Scope Controls */}
          <div className="p-3.5 border-t border-slate-800 space-y-2.5 text-xs">
            <label className="block">
              <span className="text-[11px] text-slate-400">Knowledge Base</span>
              <select
                value={kbId}
                onChange={(e) => setKbId(e.target.value)}
                className="mt-1 w-full h-8 px-2.5 rounded-md bg-[#0A101D] border border-slate-700 text-slate-200"
              >
                <option value="all">All authorized</option>
                {kbs.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-400">Department Filter</span>
              <select
                value={departmentFilter}
                onChange={(e) => setDepartmentFilter(e.target.value as Department | 'All')}
                className="mt-1 w-full h-8 px-2.5 rounded-md bg-[#0A101D] border border-slate-700 text-slate-200"
              >
                <option value="All">All Departments</option>
                {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] text-slate-400">Model</span>
                <select
                  value={model}
                  onChange={(e) => {
                    userTouchedModelRef.current = true;
                    setModel(e.target.value);
                  }}
                  className="mt-1 w-full h-8 px-2 rounded-md bg-[#0A101D] border border-slate-700 text-slate-200 text-[11px]"
                >
                  <option value="gemini-helium">gemini-helium</option>
                  <option value="gemini-3.5-flash-lite">flash-lite</option>
                  <option value="gemini-4-neon">gemini-4-neon</option>
                </select>
              </label>
              <label className="block">
                <span className="text-[11px] text-slate-400">Retrieval</span>
                <select
                  value={searchMode}
                  onChange={(e) => setSearchMode(e.target.value as SearchMode)}
                  className="mt-1 w-full h-8 px-2 rounded-md bg-[#0A101D] border border-slate-700 text-slate-200 text-[11px]"
                >
                  <option value="hybrid">Hybrid</option>
                  <option value="keyword">Keyword</option>
                  <option value="vector">Vector</option>
                </select>
              </label>
            </div>
          </div>
        </Panel>

        {/* Center: Main Chat Area */}
        <Panel className="xl:col-span-6 flex flex-col max-h-[680px]">
          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {loadingDetail && !activeConv ? (
              <div className="h-40 rounded-xl bg-slate-800/30 animate-pulse" />
            ) : !activeConv || (activeConv.messages ?? []).length === 0 ? (
              <div className="py-10 text-center space-y-5">
                <div>
                  <h3 className="text-base font-semibold text-slate-100">Ask your authorized enterprise knowledge base</h3>
                  <p className="text-xs text-slate-400 mt-1 max-w-md mx-auto">
                    Queries pass prompt-injection screening, backend authorization filtering, and hybrid chunk retrieval before synthesis.
                  </p>
                </div>
                <div className="grid sm:grid-cols-2 gap-2.5 max-w-lg mx-auto text-left">
                  {SUGGESTED_QUESTIONS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void sendQuery(q)}
                      className="p-3 rounded-lg bg-[#0A101D] border border-slate-800 hover:border-cyan-500/40 text-xs text-slate-300 transition-colors cursor-pointer"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              activeConv.messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`rounded-xl p-4 border ${
                    msg.role === 'user'
                      ? 'bg-violet-600/15 border-violet-500/30 ml-8'
                      : 'bg-[#0A101D] border-slate-800 mr-4'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 mb-2 text-[11px] text-slate-400">
                    <span className="font-medium text-slate-200">
                      {msg.role === 'user' ? currentUser?.name ?? 'You' : 'NexusAI Assistant'}
                    </span>
                    <div className="flex items-center gap-2">
                      {msg.evidenceRedacted && (
                        <StateLabel label="Evidence Redacted" tone="warning" />
                      )}
                      {msg.retrievalDetails && (
                        <StateLabel
                          label={
                            msg.retrievalDetails.groundingStatus === 'grounded-live'
                              ? 'Grounded (Live Gemini)'
                              : msg.retrievalDetails.groundingStatus === 'grounded-demo'
                                ? 'Grounded (Demo)'
                                : msg.retrievalDetails.groundingStatus === 'injection-blocked'
                                  ? 'Blocked by Guardrail'
                                  : 'Insufficient Evidence'
                          }
                          tone={
                            msg.retrievalDetails.groundingStatus === 'grounded-live'
                              ? 'success'
                              : msg.retrievalDetails.groundingStatus === 'injection-blocked'
                                ? 'danger'
                                : msg.retrievalDetails.groundingStatus === 'insufficient-evidence'
                                  ? 'warning'
                                  : 'info'
                          }
                        />
                      )}
                      <span className="font-mono">{formatDateTime(msg.timestamp)}</span>
                    </div>
                  </div>

                  {msg.role === 'assistant' ? (
                    <div className="nexus-markdown text-sm text-slate-200">
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
                    </div>
                  ) : (
                    <p className="text-sm text-slate-100 whitespace-pre-wrap">{msg.content}</p>
                  )}

                  {msg.role === 'assistant' && (
                    <div className="mt-3 pt-2.5 border-t border-slate-800/70 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleCopy(msg.content)}
                          className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-100 cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" /> Copy
                        </button>
                        {lastUserPrompt && (
                          <button
                            type="button"
                            onClick={() => void sendQuery(lastUserPrompt)}
                            className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-100 cursor-pointer"
                          >
                            <RotateCcw className="w-3.5 h-3.5" /> Regenerate
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setSelectedMessage(msg)}
                          className="text-cyan-300 hover:text-cyan-200 cursor-pointer"
                        >
                          Inspect ({msg.citations?.length ?? 0} {(msg.citations?.length ?? 0) === 1 ? 'source' : 'sources'})
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          aria-label="Helpful response"
                          onClick={() => void handleFeedback(msg, 'up')}
                          className={`p-1 rounded cursor-pointer ${msg.feedback === 'up' ? 'text-emerald-300' : 'text-slate-500 hover:text-slate-200'}`}
                        >
                          <ThumbsUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          aria-label="Unhelpful response"
                          onClick={() => void handleFeedback(msg, 'down')}
                          className={`p-1 rounded cursor-pointer ${msg.feedback === 'down' ? 'text-rose-300' : 'text-slate-500 hover:text-slate-200'}`}
                        >
                          <ThumbsDown className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))
            )}
            {sending && (
              <div className="rounded-xl p-4 bg-[#0A101D] border border-slate-800 mr-4 space-y-2">
                <p className="text-[11px] font-medium text-cyan-300">
                  {streamingText
                    ? 'Streaming grounded response...'
                    : 'Running prompt-injection guard, authorization filter, and hybrid retrieval...'}
                </p>
                {streamingText && (
                  <div className="nexus-markdown text-sm text-slate-200">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{streamingText}</ReactMarkdown>
                  </div>
                )}
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <form onSubmit={handleSubmit} className="p-3.5 border-t border-slate-800 space-y-2">
            {activeConv && activeConv.messages.length > 0 && (
              <p className="text-[11px] text-slate-500">
                Multi-turn context active · Follow-up questions reference the previous turns in this thread.
              </p>
            )}
            <div className="flex items-end gap-2.5">
              <textarea
                rows={2}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendQuery(prompt);
                  }
                }}
                placeholder={
                  activeConv && activeConv.messages.length > 0
                    ? 'Ask a follow-up question or start a new topic...'
                    : 'Ask a question grounded in your enterprise knowledge...'
                }
                aria-label="Ask AI Assistant"
                className="flex-1 rounded-lg bg-[#0A101D] border border-slate-700 p-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500/60 resize-none"
              />
            <button
              type="submit"
              disabled={sending || !prompt.trim()}
              aria-label="Send message"
              className="h-11 px-4 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-medium inline-flex items-center gap-1.5 disabled:opacity-40 cursor-pointer shrink-0"
            >
              <Send className="w-4 h-4" />
              <span className="hidden sm:inline text-xs">Send</span>
            </button>
            </div>
          </form>
        </Panel>

        {/* Right: Citations & Retrieval Details */}
        <Panel className="xl:col-span-3 flex flex-col max-h-[680px]">
          <div className="p-2 border-b border-slate-800 flex gap-1">
            <button
              type="button"
              onClick={() => setRightTab('citations')}
              className={`flex-1 py-1.5 rounded-md text-xs font-medium cursor-pointer ${
                rightTab === 'citations' ? 'bg-slate-800 text-cyan-200' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Sources ({selectedMessage?.citations?.length ?? 0})
            </button>
            <button
              type="button"
              onClick={() => setRightTab('retrieval')}
              className={`flex-1 py-1.5 rounded-md text-xs font-medium cursor-pointer ${
                rightTab === 'retrieval' ? 'bg-slate-800 text-cyan-200' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              RAG Details
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-3.5 text-xs space-y-3">
            {rightTab === 'citations' ? (
              selectedMessage?.citations && selectedMessage.citations.length > 0 ? (
                selectedMessage.citations.map((cit, i) => (
                  <div key={cit.id} className="rounded-lg border border-slate-800 bg-[#0A101D] p-3 space-y-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <p className="font-semibold text-slate-100">
                        [{i + 1}] {cit.documentTitle}
                      </p>
                      {typeof cit.score === 'number' && (
                        <span className="font-mono tabular-nums text-cyan-300 shrink-0">
                          {cit.score.toFixed(2)}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500">
                      {cit.sourceReference} · {cit.section ?? 'General'} {cit.pageNumber ? `· p.${cit.pageNumber}` : ''}
                    </p>
                    <p className="text-slate-300 leading-relaxed">{cit.snippet}</p>
                    {cit.scoreMethod && (
                      <p className="text-[10px] font-mono text-slate-500">{cit.scoreMethod}</p>
                    )}
                  </div>
                ))
              ) : (
                <p className="text-slate-500">Select an assistant response to inspect exact cited chunks.</p>
              )
            ) : selectedMessage?.retrievalDetails ? (
              <div className="space-y-3">
                <dl className="space-y-2 rounded-lg border border-slate-800 bg-[#0A101D] p-3">
                  <div className="flex justify-between"><dt className="text-slate-400">Model</dt><dd className="font-mono text-slate-200">{selectedMessage.retrievalDetails.modelUsed}</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-400">Mode</dt><dd className="text-slate-200">{selectedMessage.retrievalDetails.mode}</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-400">Chunks used</dt><dd className="font-mono tabular-nums text-slate-200">{selectedMessage.retrievalDetails.chunksUsed} / {selectedMessage.retrievalDetails.chunksConsidered}</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-400">Retrieval ms</dt><dd className="font-mono tabular-nums text-cyan-300">{selectedMessage.retrievalDetails.retrievalLatencyMs} ms</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-400">Generation ms</dt><dd className="font-mono tabular-nums text-violet-300">{selectedMessage.retrievalDetails.generationLatencyMs} ms</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-400">Est. tokens</dt><dd className="font-mono tabular-nums text-slate-200">{selectedMessage.retrievalDetails.inputTokensEstimated + selectedMessage.retrievalDetails.outputTokensEstimated}</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-400">Est. cost</dt><dd className="font-mono tabular-nums text-slate-200">${selectedMessage.retrievalDetails.estimatedCostUsd.toFixed(6)}</dd></div>
                </dl>
                <div>
                  <p className="font-semibold text-slate-200 mb-2">Pipeline Trace</p>
                  <ul className="space-y-1.5">
                    {selectedMessage.retrievalDetails.pipelineStages.map((s) => (
                      <li key={s.name} className="flex items-center justify-between gap-2 text-[11px] bg-[#0A101D] border border-slate-800 rounded-md px-2.5 py-1.5">
                        <span className="text-slate-300 truncate">{s.name}</span>
                        <span className={`font-mono shrink-0 ${s.status === 'blocked' ? 'text-rose-300' : 'text-slate-400'}`}>
                          {s.durationMs}ms
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : (
              <p className="text-slate-500">No retrieval telemetry selected yet.</p>
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}
