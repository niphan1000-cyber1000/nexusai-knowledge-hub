import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between mb-6">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-50">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-slate-400 max-w-3xl">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0 flex-wrap">{actions}</div>}
    </div>
  );
}

export function Panel({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`rounded-xl bg-[#0D1424] border border-slate-800/80 ${className}`}>
      {children}
    </div>
  );
}

export function KpiCard({
  label,
  value,
  meta,
  tone = 'default',
}: {
  label: string;
  value: string | number;
  meta?: string;
  tone?: 'default' | 'cyan' | 'violet' | 'emerald' | 'amber' | 'rose';
}) {
  const accentText =
    tone === 'cyan'
      ? 'text-cyan-300'
      : tone === 'violet'
        ? 'text-violet-300'
        : tone === 'emerald'
          ? 'text-emerald-300'
          : tone === 'amber'
            ? 'text-amber-300'
            : tone === 'rose'
              ? 'text-rose-300'
              : 'text-slate-50';

  return (
    <div className="rounded-xl bg-[#0D1424] border border-slate-800/80 p-4 transition-colors hover:border-slate-700/80">
      <p className="text-xs font-medium text-slate-400 truncate">{label}</p>
      <p className={`mt-2 ${typeof value === 'string' && /[a-zA-Z]{3,}/.test(value) ? 'text-xl' : 'text-2xl'} font-semibold tracking-tight tabular-nums font-mono ${accentText}`}>
        {value}
      </p>
      {meta && <p className="mt-1 text-xs text-slate-500 truncate">{meta}</p>}
    </div>
  );
}

export function StateLabel({
  label,
  tone = 'neutral',
}: {
  label: string;
  tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'violet';
}) {
  const color =
    tone === 'success'
      ? 'text-emerald-300'
      : tone === 'warning'
        ? 'text-amber-300'
        : tone === 'danger'
          ? 'text-rose-300'
          : tone === 'info'
            ? 'text-cyan-300'
            : tone === 'violet'
              ? 'text-violet-300'
              : 'text-slate-300';
  return <span className={`text-xs font-medium whitespace-nowrap ${color}`}>{label}</span>;
}

export function toneForRisk(risk: string): 'neutral' | 'success' | 'warning' | 'danger' | 'info' {
  switch (risk) {
    case 'Critical':
    case 'High':
      return 'danger';
    case 'Medium':
      return 'warning';
    case 'Low':
      return 'info';
    default:
      return 'neutral';
  }
}

export function toneForStatus(status: string): 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'violet' {
  switch (status) {
    case 'Indexed':
    case 'Completed':
    case 'Success':
    case 'Mitigated':
    case 'Approved':
      return 'success';
    case 'Waiting for approval':
    case 'Pending':
    case 'In Remediation':
    case 'Chunking':
    case 'Embedding':
      return 'warning';
    case 'Failed':
    case 'Denied':
    case 'Blocked':
    case 'Rejected':
    case 'Open':
      return 'danger';
    case 'Running':
    case 'Extracting':
    case 'Validating':
      return 'info';
    default:
      return 'neutral';
  }
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-dashed border-slate-800 bg-[#0A101D] py-12 px-6 text-center">
      <p className="text-sm font-medium text-slate-200">{title}</p>
      <p className="mt-1 text-xs text-slate-400 max-w-md mx-auto">{description}</p>
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function SideDrawer({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/70 backdrop-blur-xs" role="dialog" aria-modal="true" aria-label={title}>
      <div className="w-full max-w-xl h-full bg-[#0B1120] border-l border-slate-800 flex flex-col">
        <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-slate-800">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-50 truncate">{title}</h2>
            {subtitle && <p className="text-xs text-slate-400 mt-0.5 truncate">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${title}`}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-5">{children}</div>
      </div>
    </div>
  );
}

export function ModalDialog({
  open,
  title,
  onClose,
  children,
  maxWidth = 'max-w-lg',
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  maxWidth?: string;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-xs" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`w-full ${maxWidth} max-h-[90vh] flex flex-col rounded-xl bg-[#0D1424] border border-slate-700/80`}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <h2 className="text-base font-semibold text-slate-50">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${title}`}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

let activeTimeZone: string | undefined;

export function setDisplayTimeZone(timeZone?: string): void {
  const cleaned = timeZone?.trim();
  if (!cleaned) {
    activeTimeZone = undefined;
    return;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: cleaned }).format(new Date());
    activeTimeZone = cleaned;
  } catch {
    activeTimeZone = undefined;
  }
}

export function formatShortDate(iso: string, timeZone = activeTimeZone): string {
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    return iso;
  }
}

export function formatDateTime(iso: string, timeZone = activeTimeZone): string {
  try {
    return new Date(iso).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    return iso;
  }
}
