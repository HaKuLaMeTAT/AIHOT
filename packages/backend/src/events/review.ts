// Jev is the primary pair-review provider when enabled; uncertain/unavailable answers use the existing judge.
import { modelFor } from "../editorial/models.ts";
import { chatJson } from "../providers/llm.ts";
import { jevRequest } from "../providers/jev.ts";
import { BudgetExceededError, ReceiptBusyError, ReceiptUnknownError, ProviderRejectedError } from "../providers/receipts.ts";
import { enqueueJevShadow, jevRelationBody } from "./jev-shadow.ts";
import { PAIR_SYSTEM, PairSchema, RELATE_PROMPT_VERSION, RELATIONS, pairUser, type Relation, type ReportView } from "./relate.ts";

// An observation-period guard, not a calibrated accuracy claim or the legacy judge's confidence scale.
export const JEV_REVIEW_MIN_CONFIDENCE = 0.9;
export const JEV_STORY_DEVELOPMENT_MIN_CONFIDENCE = 0.85;
export const JEV_REVIEW_VERSION = "relation-primary-v1";
type ReviewPurpose = "group_review" | "group_story_review";

export async function reviewReports(subject: string, a: ReportView, b: ReportView, purpose: ReviewPurpose) {
  if (process.env.JEV_GROUP_REVIEW_ENABLED === "true") {
    let reason = "unavailable";
    let receiptId: number | undefined;
    let minConfidence = JEV_REVIEW_MIN_CONFIDENCE;
    const storyDevelopmentThreshold = purpose === "group_story_review"
      ? { sameStoryMinConfidence: JEV_STORY_DEVELOPMENT_MIN_CONFIDENCE }
      : {};
    try {
      const body = jevRelationBody(a, b);
      const result = await jevRequest({ body, subject, purpose: `jev_${purpose}`, promptVersion: JEV_REVIEW_VERSION,
        context: { input: body.state, minConfidence, ...storyDevelopmentThreshold } });
      receiptId = result.receiptId;
      const answer = result.response.answers.relation;
      if (answer?.type === "choice" && RELATIONS.includes(answer.choice as Relation)) {
        if (purpose === "group_story_review" && answer.choice === "SAME_STORY") {
          minConfidence = JEV_STORY_DEVELOPMENT_MIN_CONFIDENCE;
        }
        if (answer.confidence >= minConfidence) {
          console.info(JSON.stringify({ msg: "jev.review.accepted", subject, purpose, receiptId, relation: answer.choice, confidence: answer.confidence, minConfidence }));
          return { relation: answer.choice as Relation, confidence: answer.confidence, difference: "", receiptId };
        }
        reason = "low_confidence";
      } else reason = "invalid_relation";
    } catch (error) {
      // Paid/unknown Jev outcomes remain in its own ledgers. Falling back never releases those receipts.
      reason = error instanceof BudgetExceededError ? "budget" : error instanceof ReceiptUnknownError ? "unknown"
        : error instanceof ReceiptBusyError ? "busy" : error instanceof ProviderRejectedError ? "rejected" : "request_failed";
    }
    console.warn(JSON.stringify({ msg: "jev.review.fallback", subject, purpose, receiptId, reason, minConfidence }));
  }
  const res = await chatJson({
    model: await modelFor("groupReview"), purpose, subject, promptVersion: RELATE_PROMPT_VERSION,
    system: PAIR_SYSTEM, user: pairUser(a, b), schema: PairSchema, temperature: 0, maxTokens: 400,
  });
  await enqueueJevShadow(subject, a, b, res.data);
  return { relation: res.data.relation, confidence: res.data.confidence, difference: res.data.difference, receiptId: res.receiptId };
}
