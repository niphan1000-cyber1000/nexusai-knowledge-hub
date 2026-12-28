/**
 * Pure multi-turn conversation helpers for contextual RAG retrieval
 * and bounded conversation history formatting.
 */
import type { ChatMessage, RetrievalResult } from '../../shared/types';
import { tokenize } from './retrieval';

const ANAPHORA_OR_FOLLOWUP_RE =
  /(?:\b(it|its|they|them|their|those|that|this|these|same|above|previous|former|latter|what about|how about|and what|tell me more|more details?|more info|follow[- ]?up|continue|elaborate|clarify|exception|exceptions|instead)\b|(?:แล้วถ้า|แล้วของ|แล้วกรณี|เพิ่มเติม|ขยายความ|อธิบายเพิ่ม|ข้อ\s*\d+|เรื่องนี้|เรื่องนั้น|อันนี้|อันนั้น|กรณีนี้|กรณีนั้น|แบบเดียวกัน|ตามข้างต้น))/i;

const GENERIC_FRAMING_TOKENS = new Set([
  'tell', 'me', 'about', 'explain', 'summarize', 'summary', 'compare', 'clarify', 'elaborate',
  'why', 'how', 'what', 'when', 'where', 'who', 'which', 'many', 'much', 'long', 'else',
  'details', 'detail', 'info', 'information', 'please', 'give', 'show', 'list',
  'ช่วย', 'บอก', 'อธิบาย', 'สรุป', 'หน่อย', 'คือ', 'อะไร', 'กี่', 'เท่าไร', 'เท่าไหร่',
  'ยังไง', 'อย่างไร', 'ทำไม', 'แค่ไหน', 'นาน', 'บ้าง', 'ไหม', 'มั้ย', 'ครับ', 'ค่ะ', 'คะ',
]);

function isEligibleHistoryMessage(msg: ChatMessage): boolean {
  if (msg.role === 'assistant' && msg.retrievalDetails?.groundingStatus === 'injection-blocked') {
    return false;
  }
  return Boolean(msg.content && msg.content.trim());
}

/**
 * Formulates a retrieval query that preserves follow-up context from prior turns
 * ONLY when the current message has anaphora/continuation cues, is underspecified,
 * or briefly continues the same overlapping topic — never pulling prior keywords on
 * short standalone topic switches (e.g., VPN -> "procurement approval limit").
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
  const isUnderspecified = contentTokens.length <= 1;
  const hasPriorOverlap = contentTokens.some((t) => priorTopicTokens.has(t));
  const looksLikeFollowUp =
    hasAnaphoraCue || isUnderspecified || (queryTokens.length <= 3 && hasPriorOverlap);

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
