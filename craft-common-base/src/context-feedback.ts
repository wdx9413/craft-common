/**
 * Ranking weights derived from observed Context usage.
 *
 * This lives in the common contract because Knowledge, Memory, Experience and
 * the Craft runtime all rank with it. Four copies of the formula had already
 * drifted apart once; one function means a number shown on a page is exactly
 * the number recall used.
 */
import type { CraftStore } from 'craft-common-store-local';
import type { JsonObject } from 'craft-common-store-local';
import { stableDigest } from './digest.ts';

/** Each verified "helpful" signal adds this much weight, capped. */
const POSITIVE_BONUS = 0.2;
/** Each unresolved incorrect/stale correction subtracts this much weight, capped. */
const NEGATIVE_PENALTY = 0.2;
const MAX_SIGNALS = 5;
const MIN_WEIGHT = 0.25;
const MAX_WEIGHT = 2;

export interface ContextFeedbackWeight {
  readonly weight: number;
  /** Negative-only multiplier: 1 when clean, lower while corrections are pending. */
  readonly penalty: number;
  readonly positive: number;
  readonly negative: number;
}

export function contextFeedbackWeight(positive: number, negative: number): number {
  return Number(Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT,
    1 + POSITIVE_BONUS * Math.min(positive, MAX_SIGNALS) - NEGATIVE_PENALTY * Math.min(negative, MAX_SIGNALS))).toFixed(6));
}

/**
 * The deterministic Evidence id for "the Host's terminal verification of this
 * Context receipt passed". The learning cycle writes it; feedback can find it
 * from the receipt alone without scanning the Evidence table.
 */
export function contextVerifiedEvidenceId(receiptId: string): string {
  return `evidence_context_verified_${stableDigest({ receipt: receiptId }).slice(-24)}`;
}

/**
 * Does this Evidence prove the usage it is attached to?
 *
 * Two honest producers exist:
 * - an independent evaluator's `program`/`confirmed` receipt;
 * - the Host's verified terminal turn, recorded by the learning cycle as a
 *   receipt-bound `host_completion_signal`.
 *
 * Both must name the same Context receipt and a passed verdict. Caller-asserted
 * evidence never counts, whatever its metadata says.
 */
export function contextUsageEvidenceVerified(store: CraftStore, receiptId: string, evidence: JsonObject | null | undefined): boolean {
  if (!evidence || evidence.record_origin === "caller_asserted") return false;
  const metadata = evidence.metadata as JsonObject | undefined;
  if (metadata?.context_receipt_id !== receiptId || metadata?.verdict !== "passed") return false;
  if (evidence.source_type === "program" && evidence.confidence === "confirmed") return true;
  return evidence.source_type === "host_completion_signal" && evidence.confidence === "bounded"
    && metadata?.provenance === "host_completion_signal" && metadata?.verification_outcome === "passed";
}

/** Historical feedback without a current, bound receipt is not proof. */
export function contextFeedbackEvidenceCurrent(store: CraftStore, feedback: JsonObject): boolean {
  if (feedback.evidence_verified !== true || !["used", "verified"].includes(String(feedback.usage_stage))
    || typeof feedback.receipt_id !== "string" || !feedback.receipt_id
    || !Array.isArray(feedback.verified_evidence_refs) || !feedback.verified_evidence_refs.length) return false;
  return (feedback.verified_evidence_refs as JsonObject[]).some(ref => {
    if (!ref || typeof ref.id !== "string" || !Number.isSafeInteger(ref.version)) return false;
    const evidence = store.find("evidence", ref.id, undefined, false);
    return evidence !== null && evidence.version === ref.version
      && contextUsageEvidenceVerified(store, String(feedback.receipt_id), evidence);
  });
}

/**
 * Only `helpful` feedback that carries verified Evidence counts as a positive
 * signal. Unresolved `incorrect`/`stale` correction tasks are a soft demotion:
 * they never change source status, but a claim or procedure reported wrong
 * should not keep outranking clean material while review is pending.
 */
export function contextFeedbackWeights(store: CraftStore, member: string, ids: readonly string[]): Map<string, ContextFeedbackWeight> {
  const wanted = new Set(ids);
  const result = new Map<string, ContextFeedbackWeight>();
  if (wanted.size === 0) return result;
  const positive = new Map<string, number>(), negative = new Map<string, number>();
  const counted = new Set<string>();
  for (const item of store.list("context_feedback", 10_000,
    (value) => value.outcome === "helpful" && value.evidence_verified === true, false)) {
    if (!contextFeedbackEvidenceCurrent(store, item)) continue;
    for (const ref of Array.isArray(item.asset_refs) ? item.asset_refs as JsonObject[] : []) {
      if (ref && ref.member === member && typeof ref.id === "string" && wanted.has(ref.id)) {
        const key = JSON.stringify([item.receipt_id, ref.id]);
        if (!counted.has(key)) { counted.add(key); positive.set(ref.id, (positive.get(ref.id) ?? 0) + 1); }
      }
    }
  }
  for (const task of store.list("context_correction_task", 10_000,
    (value) => (value.status === "pending_review" || value.status === "confirmed")
      && (value.outcome === "incorrect" || value.outcome === "stale"), false)) {
    const ref = task.asset_ref as JsonObject | undefined;
    if (ref?.member === member && typeof ref.id === "string" && wanted.has(ref.id)) negative.set(ref.id, (negative.get(ref.id) ?? 0) + 1);
  }
  for (const id of wanted) {
    const positiveCount = positive.get(id) ?? 0, negativeCount = negative.get(id) ?? 0;
    const weight = contextFeedbackWeight(positiveCount, negativeCount);
    const penalty = Math.min(1, Math.max(MIN_WEIGHT, 1 - NEGATIVE_PENALTY * Math.min(negativeCount, MAX_SIGNALS)));
    result.set(id, { weight, penalty: Number(penalty.toFixed(6)), positive: positiveCount, negative: negativeCount });
  }
  return result;
}
