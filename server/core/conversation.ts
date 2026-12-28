/**
 * Pure multi-turn conversation helpers for contextual RAG retrieval
 * and bounded conversation history formatting.
 */
import type { ChatMessage, RetrievalResult } from '../../shared/types';
import { tokenize } from './retrieval';

const FOLLOW_UP_CUE_RE =
  /(?:\b(it|its|they|them|their|those|that|this|these|more|details?|elaborate|explain|clarify|why|how about|what about|compare|summarize|summary|continue|exception|exceptions|same|above)\b|(?:แล้วถ้า|แล้วของ|แล้วกรณี|เพิ่มเติม|ขยายความ|สรุปให้|อธิบายเพิ่ม|ข้อ\s*\d+|เรื่องนี้|เรื่องนั้น|อันนี้|อันนั้น|กรณีนี้|แบบเดียวกัน|ตามข้างต้น))/i;

function isEligibleHistoryMessage(msg: ChatMessage): boolean {
  if (msg.role === 'assistant' && msg.retrievalDetails?.groundingStatus === 'injection-blocked') {
    return false;
  }
  return Boolean(msg.content && msg.content.trim());
}

/**
 * Formulates a retrieval query that preserves follow-up context from prior turns
 * when the current user message relies on earlier questions or anaphora.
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
  const looksLikeFollowUp = FOLLOW_UP_CUE_RE.test(clean) || queryTokens.length <= 4;
  const lastUserQuestion = recentUsers[recentUsers.length - 1]?.content.trim() ?? '';

  if (!looksLikeFollowUp) {
    return { retrievalQuery: clean, usedHistory: false, priorUserTurnsUsed: 0 };
  }

  const anchorParts: string[] = [];
  const seenTokens = new Set(queryTokens);

  // Pull salient topic terms from the most recent 1-2 user turns + cited titles if available
  for (const prevMsg of recentUsers.slice(-2)) {
    const prevTokens = tokenize(prevMsg.content);
    const freshTerms = prevTokens.filter((t) => !seenTokens.has(t)).slice(0, 8);
    if (freshTerms.length > 0) {
      for (const t of freshTerms) seenTokens.add(t);
      anchorParts.push(freshTerms.join(' '));
    }
  }

  // Also grab document titles from the latest assistant response citations if relevant
  const lastAssistant = [...previousMessages]
    .reverse()
    .find((m) => m.role === 'assistant' && isEligibleHistoryMessage(m));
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
