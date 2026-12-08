// Collection jobs: per-source fetch runs and body extraction before analysis.
import type { PgBoss } from "pg-boss";
import { collectSource, collectXShard } from "../sources/collect.ts";
import { checkMpAccount } from "../sources/mp.ts";
import { work, ensureQueue, QUEUES } from "./queue.ts";
import { registerExtractionJobs } from "./content.ts";

export async function registerSourceJobs(boss: PgBoss) {
  await ensureQueue(QUEUES.fetchSource);
  await work<{ sourceId: string; force?: boolean }>(boss, QUEUES.fetchSource, { localConcurrency: Number(process.env.FETCH_CONCURRENCY || 8), pollingIntervalSeconds: 2 }, async ([job]) => {
    if (!job) return;
    return collectSource(job.data.sourceId, { force: job.data.force });
  });
  await ensureQueue(QUEUES.fetchXShard);
  // One search per shard of X accounts; the SocialData per-minute budget is shared with the reset monitor.
  await work<{ key: string; sourceIds: string[] }>(boss, QUEUES.fetchXShard, { localConcurrency: 2, pollingIntervalSeconds: 2 }, async ([job]) => {
    if (!job) return;
    return collectXShard(job.data.key, job.data.sourceIds);
  });
  await ensureQueue(QUEUES.mpCheck);
  // Dajiala allows a few requests per second; two accounts at a time stays well under it.
  await work<{ sourceId: string; reason?: "schedule" | "manual" }>(boss, QUEUES.mpCheck, { localConcurrency: 2, pollingIntervalSeconds: 2 }, async ([job]) => {
    if (!job) return;
    return checkMpAccount(job.data.sourceId, job.data.reason ?? "schedule");
  });
  await registerExtractionJobs(boss);
}
