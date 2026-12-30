/**
 * Strict state machine for AI Agent execution lifecycle and human approval decisions.
 * Prevents duplicate approvals, post-cancel approvals, terminal-state mutations,
 * and invalid lifecycle transitions.
 */
import type { AgentExecution, AgentStatus, User } from '../../shared/types';

export const ALLOWED_AGENT_TRANSITIONS: Record<AgentStatus, readonly AgentStatus[]> = {
  Pending: ['Running', 'Failed', 'Cancelled'],
  Running: ['Waiting for approval', 'Completed', 'Failed', 'Cancelled'],
  'Waiting for approval': ['Completed', 'Cancelled', 'Failed'],
  Completed: [],
  Failed: [],
  Cancelled: [],
};

export function isValidAgentTransition(from: AgentStatus, to: AgentStatus): boolean {
  return ALLOWED_AGENT_TRANSITIONS[from].includes(to);
}

export function isTerminalAgentStatus(status: AgentStatus): boolean {
  return status === 'Completed' || status === 'Failed' || status === 'Cancelled';
}

function makeStateError(message: string, code: string, status = 409): Error & { code: string; status: number } {
  const err = new Error(message) as Error & { code: string; status: number };
  err.code = code;
  err.status = status;
  return err;
}

export function applyApprovalDecision(
  run: AgentExecution,
  decision: 'Approved' | 'Rejected',
  decider: User,
  note: string,
  nowIso = new Date().toISOString(),
): AgentExecution {
  if (!run.pendingApproval) {
    throw makeStateError('No pending approval exists for this execution.', 'APPROVAL_NOT_FOUND', 404);
  }
  if (run.pendingApproval.decision) {
    throw makeStateError(
      `Approval was already ${run.pendingApproval.decision.toLowerCase()} by ${run.pendingApproval.decidedBy ?? 'an operator'}.`,
      'APPROVAL_ALREADY_DECIDED',
      409,
    );
  }
  if (run.status === 'Cancelled') {
    throw makeStateError('Cannot approve or reject a cancelled execution.', 'INVALID_STATE_TRANSITION', 409);
  }
  if (decision === 'Approved' && run.ownerId && run.ownerId === decider.id) {
    throw makeStateError(
      'Separation of duties: the user who initiated an agent run cannot approve its consequential action.',
      'SELF_APPROVAL_FORBIDDEN',
      403,
    );
  }
  const targetStatus: AgentStatus = decision === 'Approved' ? 'Completed' : 'Cancelled';
  if (!isValidAgentTransition(run.status, targetStatus)) {
    throw makeStateError(
      `Cannot transition agent execution from "${run.status}" to "${targetStatus}".`,
      'INVALID_STATE_TRANSITION',
      409,
    );
  }

  const next: AgentExecution = structuredClone(run);
  next.pendingApproval!.decision = decision;
  next.pendingApproval!.decidedBy = decider.email;
  next.pendingApproval!.decidedAt = nowIso;
  next.pendingApproval!.decisionNote = note;
  next.status = targetStatus;
  next.completedAt = nowIso;
  const lastStep = next.steps[next.steps.length - 1];
  if (lastStep) {
    lastStep.status = decision === 'Approved' ? 'completed' : 'skipped';
    lastStep.toolOutputSummary = `${decision} by ${decider.name}${note ? `: ${note}` : ''}`;
  }
  return next;
}

export function applyAgentCancellation(
  run: AgentExecution,
  nowIso = new Date().toISOString(),
): AgentExecution {
  if (!isValidAgentTransition(run.status, 'Cancelled')) {
    throw makeStateError(
      `Cannot cancel agent execution in terminal state "${run.status}".`,
      'INVALID_STATE_TRANSITION',
      409,
    );
  }
  const next: AgentExecution = structuredClone(run);
  next.status = 'Cancelled';
  next.completedAt = nowIso;
  const lastStep = next.steps[next.steps.length - 1];
  if (lastStep && lastStep.status === 'waiting') {
    lastStep.status = 'skipped';
    lastStep.toolOutputSummary = 'Cancelled prior to approval decision.';
  }
  return next;
}

export function sanitizeFailureReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Execution failed unexpectedly.';
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || 'Execution failed unexpectedly.';
  const scrubbed = firstLine
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[REDACTED_DATABASE_URL]')
    .replace(/(?:password|secret|token|apiKey)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED_CREDENTIAL]')
    .trim();
  return scrubbed.slice(0, 240) || 'Execution failed unexpectedly.';
}
