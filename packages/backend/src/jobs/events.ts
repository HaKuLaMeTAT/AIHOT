// Event jobs: serial grouping, debounced digests.
import type { PgBoss } from "pg-boss";
import { groupArticle } from "../events/group.ts";
import { composeStoryDigest } from "../events/digest.ts";
import { runJevShadow, type JevShadowJob } from "../events/jev-shadow.ts";
import { BudgetExceededError, ReceiptBusyError } from "../providers/receipts.ts";
import { settleNonEditorial } from "./content.ts";
import { work, ensureQueue, enqueue, QUEUES } from "./queue.ts";

export async function registerEventJobs(boss: PgBoss) {
  await ensureQueue(QUEUES.group);
  // Serial on purpose: two reports of the same new fact must not both create it.
  await work<{ articleId: string; signalOnly?: boolean; force?: boolean }>(boss, QUEUES.group, { localConcurrency: 1, pollingIntervalSeconds: 0.5 }, async ([job]) => {
    if (!job) return;
    try {
      // A discussion post comes here straight from collection: record it first (settleNonEditorial).
      if (job.data.signalOnly && !job.data.force && !(await settleNonEditorial(job.data.articleId)).group) return { verdict: "skipped" };
      const result = await groupArticle(job.data.articleId, { signalOnly: job.data.signalOnly, force: job.data.force });
      if (result.storyId && !result.verdict.startsWith("signal")) {
        await enqueue(QUEUES.digest, { storyId: result.storyId }, { singletonKey: `story:${result.storyId}`, startAfter: 60 });
      }
      return result;
    } catch (error) {
      if (error instanceof BudgetExceededError || error instanceof ReceiptBusyError) {
        await enqueue(QUEUES.group, job.data, { singletonKey: `budget:${job.id}`, startAfter: error instanceof BudgetExceededError ? error.retryAfterSeconds : 60 });
        return { verdict: "waiting" };
      }
      throw error;
    }
  });
  await ensureQueue(QUEUES.digest);
  await work<{ storyId: number; afterCorrection?: boolean }>(boss, QUEUES.digest, { localConcurrency: Number(process.env.DIGEST_CONCURRENCY || 3), pollingIntervalSeconds: 5 }, async ([job]) => {
    if (!job) return;
    try { return await composeStoryDigest(job.data.storyId, { afterCorrection: job.data.afterCorrection }); }
    catch (error) {
      if (!(error instanceof BudgetExceededError || error instanceof ReceiptBusyError)) throw error;
      await enqueue(QUEUES.digest, job.data, { singletonKey: `budget:${job.id}`, startAfter: error instanceof BudgetExceededError ? error.retryAfterSeconds : 60 });
      return { verdict: "waiting" };
    }
  });
  if (process.env.JEV_SHADOW_ENABLED === "true") {
    try {
      await ensureQueue(QUEUES.jevShadow);
      await work<JevShadowJob>(boss, QUEUES.jevShadow, { localConcurrency: 1, pollingIntervalSeconds: 5 }, async ([job]) => {
        if (!job) return;
        return runJevShadow(job.data);
      });
    } catch {
      console.warn(JSON.stringify({ level: "warn", msg: "jev.shadow.worker.failed" }));
    }
  }
}
