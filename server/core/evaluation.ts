/**
 * Pure heuristic evaluation & cost estimation helpers.
 * All scores are transparently derived from lexical/source overlap
 * unless augmented by an explicit Gemini evaluator.
 */
import type { ModelPricingEntry } from '../../shared/types';
import { tokenize } from './retrieval';

export function tokenOverlapRatio(reference: string, candidate: string): number {
  const refTokens = new Set(tokenize(reference));
  if (refTokens.size === 0) return 0;
  const candTokens = new Set(tokenize(candidate));
  let hit = 0;
  for (const tok of refTokens) {
    if (candTokens.has(tok)) hit += 1;
  }
  return Number(Math.min(1, hit / refTokens.size).toFixed(3));
}

export function estimateApiCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  pricing: ModelPricingEntry[],
): number {
  const entry =
    pricing.find((p) => p.model === model) ??
    { model, inputPer1MTokensUsd: 0.15, outputPer1MTokensUsd: 0.6 };
  const cost =
    (Math.max(0, inputTokens) / 1_000_000) * entry.inputPer1MTokensUsd +
    (Math.max(0, outputTokens) / 1_000_000) * entry.outputPer1MTokensUsd;
  return Number(cost.toFixed(6));
}

export interface CaseMetricInputs {
  question: string;
  expectedAnswer: string;
  generatedAnswer: string;
  expectedSourceTitles: string[];
  retrievedSourceTitles: string[];
  retrievedContext: string;
  passThreshold: number;
}

export interface ComputedCaseMetrics {
  retrievalRelevance: number;
  contextRelevance: number;
  groundedness: number;
  citationAccuracy: number;
  answerCompleteness: number;
  answerRelevance: number;
  unsupportedClaimRate: number;
  passed: boolean;
  failureReasons: string[];
}

export function computeHeuristicEvaluationMetrics(input: CaseMetricInputs): ComputedCaseMetrics {
  const expectedSourcesLower = input.expectedSourceTitles.map((s) => s.toLowerCase());
  const retrievedSourcesLower = input.retrievedSourceTitles.map((s) => s.toLowerCase());

  const citationHits =
    expectedSourcesLower.length === 0
      ? 1
      : expectedSourcesLower.filter((exp) =>
          retrievedSourcesLower.some((ret) => ret.includes(exp) || exp.includes(ret)),
        ).length;
  const citationAccuracy =
    expectedSourcesLower.length === 0
      ? 1
      : Number((citationHits / expectedSourcesLower.length).toFixed(3));

  const retrievalRelevance = tokenOverlapRatio(input.question, input.retrievedContext);
  const contextRelevance = tokenOverlapRatio(input.expectedAnswer, input.retrievedContext);
  const groundedness = tokenOverlapRatio(input.generatedAnswer, input.retrievedContext);
  const answerCompleteness = tokenOverlapRatio(input.expectedAnswer, input.generatedAnswer);
  const answerRelevance = Math.max(
    tokenOverlapRatio(input.question, input.generatedAnswer),
    answerCompleteness,
  );
  const unsupportedClaimRate = Number(Math.max(0, 1 - groundedness).toFixed(3));

  const failureReasons: string[] = [];
  if (citationAccuracy < 0.5) failureReasons.push('Expected source document not cited in retrieval results.');
  if (groundedness < 0.45) failureReasons.push('Low lexical grounding overlap with retrieved context.');
  if (answerCompleteness < input.passThreshold * 0.85) {
    failureReasons.push('Answer completeness below configured threshold.');
  }

  const composite =
    groundedness * 0.3 +
    citationAccuracy * 0.25 +
    answerCompleteness * 0.25 +
    contextRelevance * 0.2;

  return {
    retrievalRelevance,
    contextRelevance,
    groundedness,
    citationAccuracy,
    answerCompleteness,
    answerRelevance: Number(answerRelevance.toFixed(3)),
    unsupportedClaimRate,
    passed: composite >= input.passThreshold && failureReasons.length <= 1,
    failureReasons,
  };
}
