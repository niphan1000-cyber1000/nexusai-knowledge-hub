/**
 * Pure multi-turn conversation helpers for contextual RAG retrieval
 * and bounded conversation history formatting.
 */
import type {
  AgentExecution,
  AgentExecutionSummary,
  ChatMessage,
  Conversation,
  ConversationSummary,
  DocumentRecord,
  KnowledgeBase,
  RetrievalResult,
  User,
} from '../../shared/types';
import { tokenize } from './retrieval';
import { isAuthorizedForDocument, isAuthorizedForKbAndDocument } from './security';

export const REDACTED_EVIDENCE_MESSAGE =
  '[Redacted: Referenced source document was deleted or is no longer accessible under your current permissions.]';

const ANAPHORA_OR_FOLLOWUP_RE =
  /(?:\b(it|its|they|them|their|those|that|this|these|same|above|previous|former|latter|what about|how about|and what|tell me more|more details?|more info|follow[- ]?up|continue|elaborate|clarify|exception|exceptions|instead)\b|แล้ว[\s\S]{0,60}?(?:ล่ะ|หล่ะ|ละ)(?:[\s?!.,]|$)|^[\s\S]{1,45}?(?:ล่ะ|หล่ะ)(?:\s*(?:ครับ|ค่ะ|คะ))?[\s?!.]*$|แล้ว(?:ถ้า|ของ|กรณี|ส่วน|เรื่อง|อัน|หาก)|เพิ่มเติม|ขยายความ|อธิบายเพิ่ม|ยกตัวอย่าง|ข้อ\s*\d+|เรื่องนี้|เรื่องนั้น|เรื่องดังกล่าว|อันนี้|อันนั้น|กรณีนี้|กรณีนั้น|แบบนี้|แบบนั้น|แบบเดียวกัน|ตามข้างต้น)/i;

const THAI_SCRIPT_ONLY_CHECK_RE = /[\u0E00-\u0E7F]/;
const THAI_EXPLICIT_TOPIC_INTRO_RE =
  /(?:วิธี|นโยบาย|ระเบียบ|คู่มือ|มาตรฐาน|หลักเกณฑ์|แนวทาง|ขั้นตอนการ|การขอ|การลา|การเบิก|การซื้อ|การตั้งค่า|การเปลี่ยน|การกู้คืน)/;
const THAI_SUBJECTLESS_START_RE =
  /^(?:ต้อง|ควร|จะ|ยัง|ไม่(?!มี)|ได้|ใช้|ทำ|ยื่น|ส่ง|แจ้ง|ติดต่อ|ขอ|เบิก|ต่อ|ต่าง|แตกต่าง|ครอบคลุม|นับ|คิด|คำนวณ|หัก|จ่าย|คืน|รับ|อนุมัติ|พิจารณา|ตรวจสอบ|เปิด|ปิด|เริ่ม|หมด|เป็น|อยู่|ให้|ใคร|ที่ไหน|เมื่อไหร่|เมื่อไร|ยังไง|อย่างไร|กี่|เท่าไหร่|เท่าไร|นาน|อะไร|เงื่อนไข|ขั้นตอน|รายละเอียด|ข้อยกเว้น|ข้อจำกัด|กำหนด|ระยะเวลา|เอกสาร|หลักฐาน|แบบฟอร์ม|ช่องทาง|วงเงิน|บทลงโทษ|ผลกระทบ|ถ้า|หาก)/;
const THAI_GENERIC_EXISTENCE_FOLLOWUP_RE =
  /^(?:ไม่|ยัง)?มี(?:แค่|เพียง)?(?:ข้อยกเว้น|ข้อจำกัด|ข้อห้าม|เงื่อนไข|รายละเอียด|ผลกระทบ|ค่าปรับ|ค่าธรรมเนียม|เอกสาร|หลักฐาน|แบบฟอร์ม|ช่องทาง|ขั้นตอน|กำหนด|ระยะเวลา|วงเงิน|บทลงโทษ|ตัวอย่าง|กี่(?:วัน|ชั่วโมง|ครั้ง|คน|เดือน|ปี|ขั้น|ระดับ|แบบ)|เท่าไหร่|เท่าไร|อะไร|เพิ่ม|บ้าง|ไหม|มั้ย|หรือเปล่า|รึเปล่า|เหรอ|หรอ)/;
const THAI_QUESTION_CUE_RE =
  /(?:ใคร|ที่ไหน|เมื่อไหร่|เมื่อไร|ยังไง|อย่างไร|กี่|เท่าไหร่|เท่าไร|นาน|อะไร|ไหม|มั้ย|หรือเปล่า|รึเปล่า|เหรอ|หรอ|ได้ไหม|ได้มั้ย|บ้าง|หน่อย|ล่ะ|หล่ะ|\?)/;

/**
 * Detects concise Thai follow-up questions that omit the subject/topic noun
 * (e.g., "ต้องขออนุมัติใคร", "ใช้เวลากี่วัน", "มีข้อยกเว้นไหม", "ยื่นที่ไหน")
 * while leaving standalone Thai topic-switch queries (e.g., "มีที่จอดรถไหม") untouched.
 */
export function isThaiSubjectDroppedFollowUp(query: string): boolean {
  const clean = query
    .trim()
    .replace(/(?:นะครับ|นะคะ|นะ|ครับ|ค่ะ|คะ)+[\s?!.]*$/g, '')
    .trim();
  if (!clean || !THAI_SCRIPT_ONLY_CHECK_RE.test(clean) || clean.length > 75) {
    return false;
  }
  // Introducing an explicit multi-char non-Thai acronym/topic (e.g., VPN, MFA, SSO) without anaphora is a standalone topic.
  if (/[a-zA-Z]{2,}/.test(clean)) {
    return false;
  }
  if (THAI_EXPLICIT_TOPIC_INTRO_RE.test(clean)) {
    return false;
  }
  return (
    (THAI_SUBJECTLESS_START_RE.test(clean) || THAI_GENERIC_EXISTENCE_FOLLOWUP_RE.test(clean)) &&
    THAI_QUESTION_CUE_RE.test(clean)
  );
}

const GENERIC_FRAMING_TOKENS = new Set([
  'tell', 'me', 'about', 'explain', 'summarize', 'summary', 'compare', 'clarify', 'elaborate',
  'why', 'how', 'what', 'when', 'where', 'who', 'which', 'many', 'much', 'long', 'else',
  'details', 'detail', 'info', 'information', 'please', 'give', 'show', 'list',
  'ช่วย', 'บอก', 'อธิบาย', 'สรุป', 'หน่อย', 'คือ', 'อะไร', 'กี่', 'เท่าไร', 'เท่าไหร่',
  'ยังไง', 'อย่างไร', 'ทำไม', 'แค่ไหน', 'นาน', 'บ้าง', 'ไหม', 'มั้ย', 'เหรอ', 'หรอ', 'ครับ', 'ค่ะ', 'คะ',
]);

const THAI_OVERLAP_STOP_WORDS = new Set([
  'มี', 'ไม่มี', 'ได้', 'ไม่ได้', 'เป็น', 'อยู่', 'จะ', 'ต้อง', 'ควร', 'ให้', 'มา', 'ไป',
  'ที่', 'ใน', 'ของ', 'และ', 'กับ', 'หรือ', 'ไม่', 'ใช่', 'ทำ', 'ขอ', 'ใช้', 'ใคร', 'ไหน',
]);

function isEligibleHistoryMessage(msg: ChatMessage): boolean {
  if (msg.evidenceRedacted || msg.content === REDACTED_EVIDENCE_MESSAGE) {
    return false;
  }
  if (msg.role === 'assistant' && msg.retrievalDetails?.groundingStatus === 'injection-blocked') {
    return false;
  }
  return Boolean(msg.content && msg.content.trim());
}

/**
 * Reauthorizes a single chat message containing retrieved document evidence against
 * current Knowledge Base and Document permissions (handling deleted docs, revoked
 * department access, role downgrades, and KB/document classification escalations).
 */
export function reauthorizeMessage(
  msg: ChatMessage,
  user: User,
  kbMap: ReadonlyMap<string, KnowledgeBase>,
  docMap: ReadonlyMap<string, DocumentRecord>,
): ChatMessage {
  const rawCitations = msg.citations ?? [];
  if (rawCitations.length === 0) {
    return msg;
  }

  const authorizedCitations = rawCitations.filter((cit) => {
    if (!cit.documentId) return false;
    const doc = docMap.get(cit.documentId);
    if (!doc) return false;
    const kb = kbMap.get(doc.knowledgeBaseId);
    if (!kb) return false;
    return isAuthorizedForKbAndDocument(user, kb, doc);
  });

  const revokedCount = rawCitations.length - authorizedCitations.length;
  if (revokedCount === 0) {
    return {
      ...msg,
      citations: authorizedCitations,
    };
  }

  return {
    ...msg,
    content: REDACTED_EVIDENCE_MESSAGE,
    citations: authorizedCitations,
    evidenceRedacted: true,
    retrievalDetails: msg.retrievalDetails
      ? {
          ...msg.retrievalDetails,
          chunksUsed: authorizedCitations.length,
          fallbackReason: undefined,
        }
      : undefined,
  };
}

export function reauthorizeConversation(
  conversation: Conversation,
  user: User,
  kbMap: ReadonlyMap<string, KnowledgeBase>,
  docMap: ReadonlyMap<string, DocumentRecord>,
): Conversation {
  return {
    ...conversation,
    messages: conversation.messages.map((msg) => reauthorizeMessage(msg, user, kbMap, docMap)),
  };
}

/**
 * Reauthorizes an agent execution against current Knowledge Base and Document permissions.
 * Redacts output, citations, and pending approval payloads if any referenced evidence or target
 * document became unauthorized or was deleted.
 */
export function reauthorizeAgentExecution(
  run: AgentExecution,
  user: User,
  kbMap: ReadonlyMap<string, KnowledgeBase>,
  docMap: ReadonlyMap<string, DocumentRecord>,
): AgentExecution {
  const rawCitations = run.citations ?? [];
  const authorizedCitations = rawCitations.filter((cit) => {
    if (!cit.documentId) return false;
    const doc = docMap.get(cit.documentId);
    if (!doc) return false;
    const kb = kbMap.get(doc.knowledgeBaseId);
    return kb
      ? isAuthorizedForKbAndDocument(user, kb, doc)
      : isAuthorizedForDocument(user, doc.department, doc.classification);
  });

  let targetRevoked = false;
  if (run.targetDocumentId) {
    const targetDoc = docMap.get(run.targetDocumentId);
    if (!targetDoc) {
      targetRevoked = true;
    } else {
      const targetKb = kbMap.get(targetDoc.knowledgeBaseId);
      const allowed = targetKb
        ? isAuthorizedForKbAndDocument(user, targetKb, targetDoc)
        : isAuthorizedForDocument(user, targetDoc.department, targetDoc.classification);
      if (!allowed) targetRevoked = true;
    }
  }

  const revokedCitations = rawCitations.length - authorizedCitations.length;
  if (!targetRevoked && revokedCitations === 0) {
    return run;
  }

  const authorizedRefs = Array.from(new Set(authorizedCitations.map((c) => c.sourceReference)));
  return {
    ...run,
    citations: targetRevoked ? [] : authorizedCitations,
    finalOutput: REDACTED_EVIDENCE_MESSAGE,
    steps: run.steps.map((step) =>
      step.stage === 'Knowledge retrieval' || step.stage === 'Analysis'
        ? {
            ...step,
            title: step.stage === 'Knowledge retrieval' ? 'Knowledge retrieval (redacted)' : step.title,
            detail: REDACTED_EVIDENCE_MESSAGE,
            toolOutputSummary: 'Redacted due to authorization change.',
          }
        : step,
    ),
    pendingApproval: run.pendingApproval
      ? {
          ...run.pendingApproval,
          actionDescription: REDACTED_EVIDENCE_MESSAGE,
          proposedPayload: {
            ...run.pendingApproval.proposedPayload,
            citedSources: targetRevoked ? [] : authorizedRefs,
            evidenceRedacted: true,
          },
        }
      : undefined,
  };
}

/**
 * Reauthorizes a ConversationSummary using referenced citation document IDs.
 * Messages with no citations are never marked revoked. Any citation with a missing/empty
 * documentId or referencing a deleted/unauthorized document sets hasRedactedEvidence: true.
 * Leaves conversation title unchanged.
 */
export function reauthorizeConversationSummary(
  summary: ConversationSummary,
  referencedDocIds: readonly string[],
  hasInvalidCitationDocId: boolean,
  user: User,
  kbMap: ReadonlyMap<string, KnowledgeBase>,
  docMap: ReadonlyMap<string, DocumentRecord>,
): ConversationSummary {
  let revoked = hasInvalidCitationDocId;
  if (!revoked && referencedDocIds.length > 0) {
    revoked = referencedDocIds.some((docId) => {
      if (!docId) return true;
      const doc = docMap.get(docId);
      if (!doc) return true;
      const kb = kbMap.get(doc.knowledgeBaseId);
      if (!kb) return true;
      return !isAuthorizedForKbAndDocument(user, kb, doc);
    });
  }
  return {
    ...summary,
    ...(revoked ? { hasRedactedEvidence: true } : {}),
  };
}

/**
 * Reauthorizes an AgentExecutionSummary using the exact same rules as reauthorizeAgentExecution
 * (including preserving existing fallback behavior when parent KB is missing).
 * Leaves objective unchanged.
 */
export function reauthorizeAgentExecutionSummary(
  summary: AgentExecutionSummary,
  referencedDocIds: readonly string[],
  user: User,
  kbMap: ReadonlyMap<string, KnowledgeBase>,
  docMap: ReadonlyMap<string, DocumentRecord>,
): AgentExecutionSummary {
  let revoked = false;
  if (summary.targetDocumentId) {
    const targetDoc = docMap.get(summary.targetDocumentId);
    if (!targetDoc) {
      revoked = true;
    } else {
      const targetKb = kbMap.get(targetDoc.knowledgeBaseId);
      const allowed = targetKb
        ? isAuthorizedForKbAndDocument(user, targetKb, targetDoc)
        : isAuthorizedForDocument(user, targetDoc.department, targetDoc.classification);
      if (!allowed) revoked = true;
    }
  }
  if (!revoked && referencedDocIds.length > 0) {
    revoked = referencedDocIds.some((docId) => {
      if (!docId) return true;
      const doc = docMap.get(docId);
      if (!doc) return true;
      const kb = kbMap.get(doc.knowledgeBaseId);
      const allowed = kb
        ? isAuthorizedForKbAndDocument(user, kb, doc)
        : isAuthorizedForDocument(user, doc.department, doc.classification);
      return !allowed;
    });
  }
  return {
    ...summary,
    ...(revoked ? { hasRedactedEvidence: true } : {}),
  };
}

/**
 * Formulates a retrieval query that preserves follow-up context from prior turns
 * ONLY when the current message has anaphora/continuation cues (incl. "แล้ว...ล่ะ"),
 * is a Thai subject-dropped follow-up, is underspecified, or briefly continues the same
 * overlapping topic — never pulling prior keywords on standalone topic switches.
 */
export function buildConversationalRetrievalQuery(
  currentQuery: string,
  previousMessages: ChatMessage[],
): {
  retrievalQuery: string;
  usedHistory: boolean;
  priorUserTurnsUsed: number;
} {
  const clean = currentQuery.trim();
  const recentUsers = previousMessages
    .filter((m) => m.role === 'user' && isEligibleHistoryMessage(m))
    .slice(-3);

  if (recentUsers.length === 0) {
    return { retrievalQuery: clean, usedHistory: false, priorUserTurnsUsed: 0 };
  }

  const queryTokens = tokenize(clean);
  const contentTokens = queryTokens.filter((t) => !GENERIC_FRAMING_TOKENS.has(t));
  const overlapCandidates = contentTokens.filter((t) => !THAI_OVERLAP_STOP_WORDS.has(t));

  const lastAssistant = [...previousMessages]
    .reverse()
    .find((m) => m.role === 'assistant' && isEligibleHistoryMessage(m));

  const priorTopicTokens = new Set<string>();
  for (const prevMsg of recentUsers.slice(-1)) {
    for (const tok of tokenize(prevMsg.content)) priorTopicTokens.add(tok);
  }
  if (lastAssistant?.citations && lastAssistant.citations.length > 0) {
    for (const tok of tokenize(lastAssistant.citations[0].documentTitle)) {
      priorTopicTokens.add(tok);
    }
  }

  const hasAnaphoraCue = ANAPHORA_OR_FOLLOWUP_RE.test(clean);
  const isThaiSubjectDropped = isThaiSubjectDroppedFollowUp(clean);
  const isUnderspecified = contentTokens.length <= 1;
  const hasPriorOverlap = overlapCandidates.some((t) => priorTopicTokens.has(t));
  const looksLikeFollowUp =
    hasAnaphoraCue ||
    isThaiSubjectDropped ||
    isUnderspecified ||
    (queryTokens.length <= 3 && hasPriorOverlap);

  const lastUserQuestion = recentUsers[recentUsers.length - 1]?.content.trim() ?? '';

  if (!looksLikeFollowUp) {
    return { retrievalQuery: clean, usedHistory: false, priorUserTurnsUsed: 0 };
  }

  const anchorParts: string[] = [];
  const seenTokens = new Set(queryTokens);

  // Pull salient topic terms strictly from the immediate prior turn so abandoned earlier topics never leak in
  const latestPrevUser = recentUsers[recentUsers.length - 1];
  if (latestPrevUser) {
    const prevTokens = tokenize(latestPrevUser.content);
    const freshTerms = prevTokens.filter((t) => !seenTokens.has(t)).slice(0, 8);
    if (freshTerms.length > 0) {
      for (const t of freshTerms) seenTokens.add(t);
      anchorParts.push(freshTerms.join(' '));
    }
  }

  // Also grab document titles from the latest assistant response citations if relevant
  if (lastAssistant?.citations && lastAssistant.citations.length > 0) {
    const titleTokens = tokenize(lastAssistant.citations[0].documentTitle)
      .filter((t) => !seenTokens.has(t))
      .slice(0, 4);
    if (titleTokens.length > 0) {
      anchorParts.push(titleTokens.join(' '));
    }
  }

  if (anchorParts.length === 0 && lastUserQuestion && lastUserQuestion !== clean) {
    anchorParts.push(lastUserQuestion.slice(0, 120));
  }

  if (anchorParts.length === 0) {
    return { retrievalQuery: clean, usedHistory: false, priorUserTurnsUsed: 0 };
  }

  const combined = `${clean} ${anchorParts.join(' ')}`.trim().slice(0, 480);
  return {
    retrievalQuery: combined,
    usedHistory: true,
    priorUserTurnsUsed: Math.min(2, recentUsers.length),
  };
}

/**
 * Formats recent prior conversation turns inside a strict character budget
 * so multi-turn follow-ups stay grounded and never inject raw document tags.
 */
export function formatConversationHistoryForPrompt(
  previousMessages: ChatMessage[],
  maxChars = 2800,
  maxMessages = 6,
): string {
  const eligible = previousMessages.filter(isEligibleHistoryMessage).slice(-maxMessages);
  if (eligible.length === 0) return '';

  const lines: string[] = [];
  let usedChars = 0;

  for (let i = eligible.length - 1; i >= 0; i -= 1) {
    const msg = eligible[i];
    const speaker = msg.role === 'user' ? 'User' : 'Assistant';
    const sanitized = msg.content
      .replace(/<\/?untrusted_document_content>/gi, '')
      .trim()
      .slice(0, 700);
    const entry = `${speaker}: ${sanitized}`;
    if (usedChars + entry.length > maxChars && lines.length > 0) {
      break;
    }
    lines.unshift(entry);
    usedChars += entry.length + 1;
  }

  return lines.join('\n');
}

export function buildDemoRagSynthesis(
  query: string,
  results: RetrievalResult[],
  previousMessages: ChatMessage[] = [],
  preferredLanguage = 'en-US',
): string {
  const bullets = results
    .map(
      (r, i) =>
        `${i + 1}. **${r.documentTitle}** (\`${r.sourceReference}\`, *${r.section ?? 'Section'}*): ${r.snippet}`,
    )
    .join('\n');

  const priorUserCount = previousMessages.filter((m) => m.role === 'user').length;
  const lastUserTurn = [...previousMessages].reverse().find((m) => m.role === 'user');
  const followUpNote =
    priorUserCount > 0 && lastUserTurn
      ? `\nFollow-up context applied from ${priorUserCount} prior turn${priorUserCount === 1 ? '' : 's'} (previous question: *"${lastUserTurn.content.slice(0, 100)}"*).\n`
      : '';
  const langNote =
    preferredLanguage && preferredLanguage !== 'en-US'
      ? ` · Preferred workspace language: \`${preferredLanguage}\``
      : '';

  return `> **Demo Synthesis Notice:** Response generated deterministically from retrieved repository chunks without calling an external LLM API${langNote}.
${followUpNote}
For your question — *"${query}"* — the authorized knowledge base contains the following relevant excerpts:

${bullets}

Verify critical policy actions against the full cited source document in the right-hand **Source References** panel.`;
}
