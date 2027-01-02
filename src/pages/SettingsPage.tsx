import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, Save, Trash2 } from 'lucide-react';
import type { ApplicationSettings, IntegrationStatus, RetentionPurgePreview } from '../../shared/types';
import { api } from '../services/api';
import { useAppContext } from '../context/AppContext';
import { PageHeader, Panel, StateLabel } from '../components/ui/DataPrimitives';

type Tab = 'general' | 'model' | 'retrieval' | 'security' | 'integrations';

export function SettingsPage() {
  const [tab, setTab] = useState<Tab>('general');
  const [settings, setSettings] = useState<ApplicationSettings | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [retentionPreview, setRetentionPreview] = useState<RetentionPurgePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [purging, setPurging] = useState(false);
  const [accessDenied, setAccessDenied] = useState<string | null>(null);
  const { showToast, refreshContext, currentUser } = useAppContext();
  const isAdmin = currentUser?.role === 'Platform Administrator';

  useEffect(() => {
    setAccessDenied(null);
    void api
      .getSettings()
      .then((res) => {
        setSettings(res.settings);
        setIntegrations(res.integrations);
      })
      .catch((err) => {
        setAccessDenied(err instanceof Error ? err.message : 'You are not authorized to view settings.');
      });
  }, [currentUser?.id]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setSaving(true);
    try {
      const res = await api.updateSettings(settings);
      setSettings(res.settings);
      setIntegrations(res.integrations);
      showToast('Workspace settings saved.', 'success');
      void refreshContext();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save settings.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handlePreviewRetention = async () => {
    if (!settings) return;
    setPreviewLoading(true);
    try {
      const res = await api.previewRetentionPurge({
        auditRetentionDays: settings.security.dataRetentionDays,
        chatRetentionDays: settings.security.chatRetentionDays ?? settings.security.dataRetentionDays,
      });
      setRetentionPreview(res.preview);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to preview expired records.', 'error');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmPurge = async () => {
    if (!retentionPreview) return;
    setPurging(true);
    try {
      const res = await api.executeRetentionPurge({
        confirm: true,
        auditRetentionDays: retentionPreview.auditRetentionDays,
        chatRetentionDays: retentionPreview.chatRetentionDays,
      });
      setRetentionPreview(null);
      showToast(
        `Purged ${res.deletedAuditLogs} audit logs, ${res.deletedTraces} traces, and ${res.deletedConversations} chats.`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to purge expired records.', 'error');
    } finally {
      setPurging(false);
    }
  };

  if (accessDenied) {
    return (
      <div className="space-y-6">
        <PageHeader title="Settings" subtitle="Workspace settings require authorized administrative access." />
        <Panel className="p-6 text-sm text-amber-200 border-amber-700/50 bg-amber-950/20">
          {accessDenied}
        </Panel>
      </div>
    );
  }

  if (!settings) {
    return <div className="h-64 rounded-xl bg-slate-800/30 animate-pulse" />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        subtitle="Configure workspace behavior, retrieval tuning, model pricing, and security controls. Server API keys are managed strictly via environment secrets."
      />

      <div className="flex flex-wrap gap-1.5 p-1 rounded-lg bg-[#0D1424] border border-slate-800 w-fit">
        {([
          ['general', 'General'],
          ['model', 'AI Model'],
          ['retrieval', 'Retrieval'],
          ['security', 'Security'],
          ['integrations', 'Integrations'],
        ] as Array<[Tab, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`px-3.5 py-1.5 rounded-md text-xs font-medium cursor-pointer ${
              tab === id ? 'bg-slate-800 text-cyan-200' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <form onSubmit={handleSave}>
        <Panel className="p-6 max-w-3xl space-y-5 text-xs">
          {tab === 'general' && (
            <>
              <label className="block">
                <span className="text-slate-300 font-medium">Workspace Name</span>
                <input
                  value={settings.general.workspaceName}
                  onChange={(e) => setSettings({ ...settings, general: { ...settings.general, workspaceName: e.target.value } })}
                  className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                />
              </label>
              <label className="block">
                <span className="text-slate-300 font-medium">Workspace Description</span>
                <textarea
                  rows={2}
                  value={settings.general.workspaceDescription}
                  onChange={(e) => setSettings({ ...settings, general: { ...settings.general, workspaceDescription: e.target.value } })}
                  className="mt-1 w-full p-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                />
              </label>
              <div className="grid sm:grid-cols-3 gap-4">
                <label className="block">
                  <span className="text-slate-300 font-medium">Application Mode (Locked)</span>
                  <select
                    disabled
                    value={settings.general.appMode}
                    aria-label="Application Mode (locked by server environment)"
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-800 text-slate-400 cursor-not-allowed"
                  >
                    <option value="DEMO">DEMO (Fictional Data)</option>
                    <option value="LIVE">LIVE (PostgreSQL + pgvector)</option>
                  </select>
                </label>
                <label className="block">
                  <span className="text-slate-300 font-medium">Language</span>
                  <input
                    value={settings.general.defaultLanguage}
                    onChange={(e) => setSettings({ ...settings, general: { ...settings.general, defaultLanguage: e.target.value } })}
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                  />
                </label>
                <label className="block">
                  <span className="text-slate-300 font-medium">Timezone</span>
                  <input
                    value={settings.general.timezone}
                    onChange={(e) => setSettings({ ...settings, general: { ...settings.general, timezone: e.target.value } })}
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                  />
                </label>
              </div>
              <p className="text-[11px] text-slate-400 bg-[#0A101D] border border-slate-800 rounded-lg p-3">
                Application mode is immutable during server runtime. Changing between DEMO and LIVE requires updating <code className="text-cyan-300">APP_MODE</code> in server configuration and restarting with verified OIDC, PostgreSQL + pgvector, and <code className="text-cyan-300">GEMINI_API_KEY</code>.
              </p>
            </>
          )}

          {tab === 'model' && (
            <>
              <div className="grid sm:grid-cols-3 gap-4">
                <label className="block">
                  <span className="text-slate-300 font-medium">Default Model</span>
                  <select
                    value={settings.aiModel.defaultModel}
                    onChange={(e) => setSettings({ ...settings, aiModel: { ...settings.aiModel, defaultModel: e.target.value } })}
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                  >
                    {!['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-4-neon'].includes(settings.aiModel.defaultModel) && (
                      <option
                        value={settings.aiModel.defaultModel}
                        disabled={/^(models\/)?gemini-4-argon(?:$|-)/i.test(settings.aiModel.defaultModel)}
                      >
                        {settings.aiModel.defaultModel}
                        {/^(models\/)?gemini-4-argon(?:$|-)/i.test(settings.aiModel.defaultModel) ? ' (deprecated)' : ''}
                      </option>
                    )}
                    <option value="gemini-helium">gemini-helium</option>
                    <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite</option>
                    <option value="gemini-4-neon">gemini-4-neon</option>
                  </select>
                </label>
                <label className="block">
                  <span className="text-slate-300 font-medium">Thinking Level</span>
                  <select
                    value={settings.aiModel.thinkingLevel}
                    onChange={(e) => setSettings({ ...settings, aiModel: { ...settings.aiModel, thinkingLevel: e.target.value as ApplicationSettings['aiModel']['thinkingLevel'] } })}
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                  >
                    <option value="minimal">minimal</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                  </select>
                </label>
                <label className="block">
                  <span className="text-slate-300 font-medium">Max Output Tokens</span>
                  <input
                    type="number"
                    min={128}
                    max={8192}
                    value={settings.aiModel.maxOutputTokens}
                    onChange={(e) => setSettings({ ...settings, aiModel: { ...settings.aiModel, maxOutputTokens: Number(e.target.value) } })}
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
              </div>
              {/^gemini-4-argon(?:$|-)/i.test(settings.aiModel.defaultModel.replace(/^models\//i, '')) && (
                <div className="text-xs text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg p-3">
                  Model <code className="font-mono">{settings.aiModel.defaultModel}</code> was deprecated on 2026-12-15 and auto-routed to <code className="font-mono">gemini-4-carbon</code>. Select <code className="font-mono">gemini-4-neon</code> or another allowed model (or configure <code className="font-mono">gemini-4-carbon</code> in <code className="font-mono">GEMINI_ALLOWED_MODELS</code>) and save.
                </div>
              )}
              <label className="block">
                <span className="text-slate-300 font-medium">System Instruction</span>
                <textarea
                  rows={4}
                  value={settings.aiModel.systemInstruction}
                  onChange={(e) => setSettings({ ...settings, aiModel: { ...settings.aiModel, systemInstruction: e.target.value } })}
                  className="mt-1 w-full p-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100"
                />
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.aiModel.streamingEnabled}
                  onChange={(e) => setSettings({ ...settings, aiModel: { ...settings.aiModel, streamingEnabled: e.target.checked } })}
                  className="accent-cyan-500 w-4 h-4"
                />
                <span className="text-slate-300">Enable real-time SSE response streaming in AI Assistant</span>
              </label>
            </>
          )}

          {tab === 'retrieval' && (
            <div className="grid sm:grid-cols-2 gap-4">
              <label className="block">
                <span className="text-slate-300 font-medium">Chunk Size (chars)</span>
                <input type="number" min={200} max={2400} value={settings.retrieval.chunkSize} onChange={(e) => setSettings({ ...settings, retrieval: { ...settings.retrieval, chunkSize: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
              </label>
              <label className="block">
                <span className="text-slate-300 font-medium">Chunk Overlap (chars)</span>
                <input type="number" min={0} max={600} value={settings.retrieval.chunkOverlap} onChange={(e) => setSettings({ ...settings, retrieval: { ...settings.retrieval, chunkOverlap: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
              </label>
              <label className="block">
                <span className="text-slate-300 font-medium">Top-K Results</span>
                <input type="number" min={1} max={20} value={settings.retrieval.topK} onChange={(e) => setSettings({ ...settings, retrieval: { ...settings.retrieval, topK: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
              </label>
              <label className="block">
                <span className="text-slate-300 font-medium">Hybrid Vector Weight (0–1)</span>
                <input type="number" step={0.05} min={0} max={1} value={settings.retrieval.hybridWeight} onChange={(e) => setSettings({ ...settings, retrieval: { ...settings.retrieval, hybridWeight: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
              </label>
              <label className="block">
                <span className="text-slate-300 font-medium">Similarity Threshold (0–1)</span>
                <input type="number" step={0.02} min={0} max={1} value={settings.retrieval.similarityThreshold} onChange={(e) => setSettings({ ...settings, retrieval: { ...settings.retrieval, similarityThreshold: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
              </label>
              <label className="block">
                <span className="text-slate-300 font-medium">Max Context Characters</span>
                <input type="number" step={500} min={1000} max={24000} value={settings.retrieval.maxContextChars} onChange={(e) => setSettings({ ...settings, retrieval: { ...settings.retrieval, maxContextChars: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
              </label>
              <label className="flex items-center gap-2 sm:col-span-2 cursor-pointer">
                <input type="checkbox" checked={settings.retrieval.rerankingEnabled} onChange={(e) => setSettings({ ...settings, retrieval: { ...settings.retrieval, rerankingEnabled: e.target.checked } })} className="accent-cyan-500 w-4 h-4" />
                <span className="text-slate-300">Enable lexical overlap reranking</span>
              </label>
            </div>
          )}

          {tab === 'security' && (
            <div className="space-y-4">
              <div className="grid sm:grid-cols-2 gap-4">
                <label className="block">
                  <span className="text-slate-300 font-medium">Session Timeout (min)</span>
                  <input type="number" min={5} max={480} value={settings.security.sessionTimeoutMinutes} onChange={(e) => setSettings({ ...settings, security: { ...settings.security, sessionTimeoutMinutes: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
                </label>
                <label className="block">
                  <span className="text-slate-300 font-medium">Max Doc Size (MB)</span>
                  <input type="number" min={1} max={25} value={settings.security.maxDocumentSizeMb} onChange={(e) => setSettings({ ...settings, security: { ...settings.security, maxDocumentSizeMb: Number(e.target.value) } })} className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono" />
                </label>
                <label className="block">
                  <span className="text-slate-300 font-medium">Audit Log &amp; Trace Retention (days)</span>
                  <input
                    type="number"
                    min={7}
                    max={3650}
                    value={settings.security.dataRetentionDays}
                    onChange={(e) => {
                      setRetentionPreview(null);
                      setSettings({ ...settings, security: { ...settings.security, dataRetentionDays: Number(e.target.value) } });
                    }}
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
                <label className="block">
                  <span className="text-slate-300 font-medium">Chat History Retention (days)</span>
                  <input
                    type="number"
                    min={7}
                    max={3650}
                    value={settings.security.chatRetentionDays ?? settings.security.dataRetentionDays}
                    onChange={(e) => {
                      setRetentionPreview(null);
                      setSettings({ ...settings, security: { ...settings.security, chatRetentionDays: Number(e.target.value) } });
                    }}
                    className="mt-1 w-full h-9 px-3 rounded-lg bg-[#0A101D] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>
              </div>
              <p className="text-[11px] text-slate-400 bg-[#0A101D] border border-slate-800 rounded-lg p-3">
                Saving retention settings updates workspace policy only and never deletes existing records automatically. Use the explicit purge tool below to inspect counts and confirm deletion.
              </p>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={settings.security.logSensitivePrompts} onChange={(e) => setSettings({ ...settings, security: { ...settings.security, logSensitivePrompts: e.target.checked } })} className="accent-cyan-500 w-4 h-4" />
                <span className="text-slate-300">Log sanitized prompt previews in audit trail (not recommended in strict privacy environments)</span>
              </label>
              <label className="flex items-center gap-2 cursor-not-allowed opacity-80">
                <input type="checkbox" checked={true} disabled readOnly className="accent-cyan-500 w-4 h-4" />
                <span className="text-slate-400">Enforce backend department &amp; classification authorization filters (Locked ON)</span>
              </label>

              <div className="rounded-lg bg-[#0A101D] border border-slate-800 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-slate-100 font-semibold text-xs">Manual Data Retention Purge</h3>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      Preview expired audit logs, traces, and chat conversations separately before confirming permanent removal.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={!isAdmin || previewLoading || purging}
                    onClick={() => void handlePreviewRetention()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-medium cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5 text-amber-300" />
                    {previewLoading ? 'Counting...' : 'Preview Expired Records'}
                  </button>
                </div>

                {retentionPreview && (
                  <div className="rounded-lg bg-amber-950/20 border border-amber-700/40 p-3.5 space-y-3">
                    <div className="flex items-start gap-2 text-amber-200">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div className="space-y-1 text-[11px]">
                        <p className="font-semibold">
                          {retentionPreview.counts.total === 0
                            ? 'No expired records match these retention thresholds.'
                            : `${retentionPreview.counts.total} expired record${retentionPreview.counts.total === 1 ? '' : 's'} ready for permanent removal:`}
                        </p>
                        <div className="grid sm:grid-cols-3 gap-2 pt-1 font-mono text-slate-200">
                          <div className="rounded bg-[#070B14] border border-slate-800 px-2.5 py-1.5">
                            Audit Logs ({retentionPreview.auditRetentionDays}d): <span className="text-amber-300">{retentionPreview.counts.auditLogs}</span>
                          </div>
                          <div className="rounded bg-[#070B14] border border-slate-800 px-2.5 py-1.5">
                            AI Traces ({retentionPreview.auditRetentionDays}d): <span className="text-amber-300">{retentionPreview.counts.traces}</span>
                          </div>
                          <div className="rounded bg-[#070B14] border border-slate-800 px-2.5 py-1.5">
                            Chat History ({retentionPreview.chatRetentionDays}d): <span className="text-amber-300">{retentionPreview.counts.conversations}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setRetentionPreview(null)}
                        disabled={purging}
                        className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleConfirmPurge()}
                        disabled={purging || retentionPreview.counts.total === 0}
                        className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer disabled:opacity-50"
                      >
                        {purging ? 'Purging...' : `Confirm Purge (${retentionPreview.counts.total})`}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'integrations' && integrations && (
            <div className="space-y-3">
              {([
                ['Backend API', integrations.backend],
                ['Authentication Provider', integrations.auth],
                ['Database & Vector Store', integrations.database],
                ['Embedding Service', integrations.embeddings],
                ['Gemini API (Server-Side)', integrations.gemini],
              ] as const).map(([name, check]) => {
                const tone =
                  check.status === 'connected'
                    ? 'success'
                    : check.status === 'configured'
                      ? 'info'
                      : check.status === 'unavailable' || check.status === 'degraded'
                        ? 'danger'
                        : 'warning';
                return (
                  <div key={name} className="rounded-lg bg-[#0A101D] border border-slate-800 p-3.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-100">{name}</span>
                      <StateLabel label={check.label} tone={tone} />
                    </div>
                    <p className="text-slate-400">{check.detail}</p>
                  </div>
                );
              })}
              <p className="text-[11px] text-slate-500 pt-1">
                Production API keys are never entered or stored in the browser. Configure secrets in the server runtime environment.
              </p>
            </div>
          )}

          {tab !== 'integrations' && (
            <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-3">
              {!isAdmin ? (
                <span className="text-[11px] text-amber-300">
                  Read-only: only Platform Administrators can modify global settings.
                </span>
              ) : <span />}
              <button
                type="submit"
                disabled={saving || !isAdmin}
                className="inline-flex items-center gap-2 px-5 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-semibold cursor-pointer disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                {saving ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          )}
        </Panel>
      </form>
    </div>
  );
}
