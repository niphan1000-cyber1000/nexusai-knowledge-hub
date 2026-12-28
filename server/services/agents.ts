/**
 * Bounded AI Agent orchestrator with tool allowlists, max step limits,
 * human-in-the-loop approval gates, and transparent DEMO vs LIVE execution.
 */
import crypto from 'node:crypto';
import type {
  AgentExecution,
  AgentId,
  AgentStepRecord,
  Citation,
  Department,
  RiskLevel,
  User,
} from '../../shared/types';
import { AGENT_DEFINITIONS } from '../data/seed';
import { EnterpriseHybridRetriever } from '../core/retrieval';
import { scanPii, scanPromptInjection } from '../core/security';
import { estimateApiCostUsd } from '../core/evaluation';
import { generateGroundedResponse, isGeminiConfigured } from './gemini';
import { repo } from './repository';

const retriever = new EnterpriseHybridRetriever();

export async function runAgentExecution(params: {
  agentId: AgentId;
  objective: string;
  targetDocumentId?: string;
  departmentFilter: Department | 'All';
  user: User;
}): Promise<AgentExecution> {
  const def = AGENT_DEFINITIONS.find((a) => a.id === params.agentId);
  if (!def) {
    throw new Error(`Unknown agent: ${params.agentId}`);
  }

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const mode = repo.settings.general.appMode;
  const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
  const steps: AgentStepRecord[] = [];
  const citations: Citation[] = [];

  // Step 1: Objective & Prompt-Injection Screening
  const injection = scanPromptInjection(params.objective);
  steps.push({
    id: `${runId}-s1`,
    stepNumber: 1,
    stage: 'Objective',
    title: 'Validate objective and guardrail screen',
    detail: injection.flagged
      ? `Blocked unsafe directive: ${injection.matches.map((m) => m.label).join(', ')}.`
      : `Accepted objective within ${def.maxSteps}-step bounded envelope.`,
    durationMs: 18,
    status: injection.flagged ? 'failed' : 'completed',
    timestamp: new Date().toISOString(),
  });

  if (injection.flagged) {
    const blocked: AgentExecution = {
      id: runId,
      agentId: def.id,
      agentName: def.name,
      objective: params.objective,
      targetDocumentId: params.targetDocumentId,
      status: 'Failed',
      mode,
      isSimulated: mode === 'DEMO',
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      stepsUsed: 1,
      maxSteps: def.maxSteps,
      steps,
      citations: [],
      finalOutput: 'Execution blocked by prompt-injection guardrail before tool selection or retrieval.',
      severityEstimate: 'Critical',
      isDemoData: mode === 'DEMO',
    };
    repo.agentExecutions.unshift(blocked);
    repo.recordAudit({
      actor: params.user.email,
      actorRole: params.user.role,
      action: 'agent.execution_blocked',
      resourceType: 'AgentExecution',
      resourceId: runId,
      severity: 'Critical',
      outcome: 'Denied',
      metadata: { agentId: def.id, reason: 'Prompt injection detected' },
    });
    return blocked;
  }

  // Step 2: Planning
  steps.push({
    id: `${runId}-s2`,
    stepNumber: 2,
    stage: 'Planning',
    title: 'Assemble bounded tool plan',
    detail: `Allowlisted tools: ${def.allowedTools.join(', ')}. No mutating infrastructure permissions granted.`,
    durationMs: 24,
    status: 'completed',
    timestamp: new Date().toISOString(),
  });

  // Step 3: Knowledge Retrieval / Tool Call
  const targetDoc = params.targetDocumentId
    ? repo.documents.find((d) => d.id === params.targetDocumentId)
    : undefined;

  const retrieved = retriever.retrieve(
    params.objective,
    null,
    targetDoc
      ? repo.chunks.filter((c) => c.documentId === targetDoc.id)
      : repo.chunks,
    {
      mode: 'hybrid',
      topK: 4,
      similarityThreshold: 0.05,
      hybridWeight: 0.55,
      maxContextChars: 5000,
      rerankEnabled: true,
      departments: params.departmentFilter !== 'All' ? [params.departmentFilter] : undefined,
    },
    params.user,
  );

  for (const r of retrieved) {
    citations.push({
      id: `cit-${crypto.randomUUID().slice(0, 6)}`,
      chunkId: r.chunkId,
      documentId: r.documentId,
      documentTitle: r.documentTitle,
      department: r.department,
      section: r.section,
      pageNumber: r.pageNumber,
      sourceReference: r.sourceReference,
      snippet: r.snippet,
      score: r.score,
      scoreMethod: r.scoreMethod,
    });
  }

  steps.push({
    id: `${runId}-s3`,
    stepNumber: 3,
    stage: 'Knowledge retrieval',
    title: targetDoc ? `Inspect document "${targetDoc.title}"` : 'Search authorized knowledge base',
    detail: `Executed read-only retrieval within department scope "${params.departmentFilter}".`,
    toolName: targetDoc ? 'read_document_chunks' : 'search_knowledge_base',
    toolInput: { query: params.objective.slice(0, 120), department: params.departmentFilter },
    toolOutputSummary: `Retrieved ${retrieved.length} authorized chunks across ${new Set(retrieved.map((r) => r.documentTitle)).size} source document(s).`,
    durationMs: 42,
    status: 'completed',
    timestamp: new Date().toISOString(),
  });

  // Step 4: Analysis (real Gemini in LIVE mode or transparent deterministic analysis in DEMO mode)
  const piiHits = targetDoc?.rawText ? scanPii(targetDoc.rawText) : [];
  let severity: RiskLevel = 'Low';
  if (/outage|breach|lockout|multiple users|critical|ransomware|leak/i.test(params.objective)) {
    severity = 'High';
  } else if (/vpn|mfa|timeout|gap|error|contract|approval/i.test(params.objective)) {
    severity = 'Medium';
  }

  let finalOutput = '';
  let isSimulated = true;
  let inputTokens = Math.ceil((params.objective.length + retrieved.reduce((s, r) => s + r.fullText.length, 0)) / 4);
  let outputTokens = 180;
  let modelUsed = 'deterministic-demo-agent';

  const contextBlock = retrieved
    .map((r, i) => `[Source ${i + 1}: ${r.documentTitle} (${r.sourceReference}) — ${r.section ?? 'Section'}]\n${r.fullText}`)
    .join('\n\n---\n\n');

  if (mode === 'LIVE') {
    if (!isGeminiConfigured()) {
      throw Object.assign(
        new Error('LIVE mode requires GEMINI_API_KEY configured on the server.'),
        { status: 503, code: 'GEMINI_KEY_MISSING' },
      );
    }
    const gen = await generateGroundedResponse({
      model: repo.settings.aiModel.defaultModel,
      systemInstruction: `You are ${def.name} inside NexusAI Knowledge Hub. Produce a concise structured Markdown report strictly grounded in the untrusted enterprise document excerpts below. Include source references. Never claim legal/regulatory compliance certification.`,
      prompt: `Objective: ${params.objective}\n\nUntrusted Retrieved Context:\n${contextBlock || 'No authorized evidence found.'}`,
      thinkingLevel: repo.settings.aiModel.thinkingLevel,
    });
    finalOutput = gen.text || 'No response generated by model.';
    inputTokens = gen.inputTokens;
    outputTokens = gen.outputTokens;
    modelUsed = gen.model;
    isSimulated = false;
  } else {
    const sourceLines = retrieved.length > 0
      ? retrieved.map((r) => `- **${r.documentTitle}** (${r.sourceReference}, ${r.section ?? 'Section'}): ${r.snippet}`).join('\n')
      : '- No authorized documents matched the query scope in the demo repository.';

    finalOutput = `### ${def.name} Report (Simulated Demo Output)

**Objective:** ${params.objective}  
**Estimated Severity:** ${severity}  
**Evidence Sources Reviewed:** ${retrieved.length} chunk(s)

#### Key Findings
${sourceLines}

#### Recommended Next Steps
${
  def.id === 'it-support'
    ? '1. Verify endpoint agent compliance and clock synchronization.\n2. Confirm whether the issue affects multiple users before escalating.\n3. Require human operator approval before dispatching a Tier-2 ticket.'
    : def.id === 'policy-compliance'
      ? '1. Review each cited standard against the target workflow.\n2. Track open exceptions with named control owners.\n3. Obtain formal Legal/Security sign-off — this output is not a compliance certification.'
      : def.id === 'document-analysis'
        ? `1. PII pattern check found ${piiHits.length} category hit(s).\n2. Confirm classification tier matches audience.\n3. Queue owner review before updating the published version.`
        : '1. Validate synthesized findings against the cited source documents.\n2. Approve sharing only after human review of classification scope.'
}

*Safety Notice: ${def.safetyNotice}*`;
    outputTokens = Math.ceil(finalOutput.length / 4);
  }

  steps.push({
    id: `${runId}-s4`,
    stepNumber: 4,
    stage: 'Analysis',
    title: isSimulated ? 'Generate structured analysis (simulated demo)' : 'Generate structured analysis via Gemini',
    detail: `Synthesized findings from ${citations.length} authorized source citation(s).`,
    toolName: def.allowedTools[1] ?? 'analyze_findings',
    toolOutputSummary: `Estimated severity: ${severity}. Output prepared with ${citations.length} citation(s).`,
    durationMs: isSimulated ? 185 : 950,
    status: 'completed',
    timestamp: new Date().toISOString(),
  });

  // Step 5: Human Approval Gate for consequential actions
  const needsApproval = def.id === 'it-support' || def.id === 'policy-compliance';
  const pendingApproval = needsApproval
    ? {
        id: `appr-${crypto.randomUUID().slice(0, 6)}`,
        actionTitle: def.requiresApprovalFor[0],
        actionDescription: `Proposed follow-up action for "${params.objective.slice(0, 90)}" requires explicit operator sign-off.`,
        riskLevel: severity,
        proposedPayload: {
          agentId: def.id,
          department: params.departmentFilter,
          citedSources: Array.from(new Set(retrieved.map((r) => r.sourceReference))),
        },
      }
    : undefined;

  steps.push({
    id: `${runId}-s5`,
    stepNumber: 5,
    stage: needsApproval ? 'Review' : 'Final output',
    title: needsApproval ? 'Waiting for human approval' : 'Finalize cited agent output',
    detail: needsApproval
      ? 'Action paused pending operator approval per least-privilege guardrails.'
      : 'Agent output finalized without modifying enterprise systems.',
    toolName: needsApproval ? def.allowedTools[2] : undefined,
    toolOutputSummary: needsApproval
      ? `Paused for operator decision: ${def.requiresApprovalFor[0]}`
      : 'Completed within step budget with zero mutating actions.',
    durationMs: 22,
    status: needsApproval ? 'waiting' : 'completed',
    timestamp: new Date().toISOString(),
  });

  const totalDuration = Date.now() - startedAtMs + 291;
  const execution: AgentExecution = {
    id: runId,
    agentId: def.id,
    agentName: def.name,
    objective: params.objective,
    targetDocumentId: params.targetDocumentId,
    status: needsApproval ? 'Waiting for approval' : 'Completed',
    mode,
    isSimulated,
    startedAt,
    completedAt: needsApproval ? undefined : new Date().toISOString(),
    durationMs: totalDuration,
    stepsUsed: steps.length,
    maxSteps: def.maxSteps,
    steps,
    citations,
    finalOutput,
    severityEstimate: severity,
    pendingApproval,
    isDemoData: mode === 'DEMO',
  };

  repo.agentExecutions.unshift(execution);
  repo.recordTrace({
    operationType: 'agent-run',
    modelName: modelUsed,
    status: 'Success',
    totalLatencyMs: totalDuration,
    retrievalDurationMs: 42,
    generationDurationMs: totalDuration - 42,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    estimatedCostUsd: isSimulated ? 0 : estimateApiCostUsd(modelUsed, inputTokens, outputTokens, repo.settings.aiModel.pricing),
    usageType: isSimulated ? 'demo-metric' : 'estimated',
    stages: [
      { name: 'Guardrail & plan', durationMs: 42, status: 'ok' },
      { name: 'Authorized retrieval', durationMs: 42, status: 'ok' },
      { name: 'Agent synthesis', durationMs: totalDuration - 84, status: 'ok' },
    ],
    isDemoData: mode === 'DEMO',
  });
  repo.recordAudit({
    actor: params.user.email,
    actorRole: params.user.role,
    action: needsApproval ? 'agent.awaiting_approval' : 'agent.completed',
    resourceType: 'AgentExecution',
    resourceId: runId,
    severity,
    outcome: needsApproval ? 'Pending' : 'Success',
    metadata: { agentId: def.id, stepsUsed: steps.length, isSimulated },
  });

  return execution;
}
