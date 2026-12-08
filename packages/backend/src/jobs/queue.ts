// Job queue on PostgreSQL (pg-boss). Business code enqueues by name; the worker process owns handlers.
import { PgBoss, type SendOptions, type WorkOptions, type Job } from "pg-boss";
import { config } from "../config.ts";
import { sql, type Db } from "../db.ts";
import { BudgetExceededError } from "../providers/receipts.ts";
import { errorSignature, logError } from "../lib/log-error.ts";

let boss: PgBoss | null = null;
let starting: Promise<PgBoss> | null = null;
let supervising = false;

export const QUEUES = {
  analyze: "content.analyze",
  analyzeAi: "content.analyze.ai",
  analyzeStock: "content.analyze.stock",
  translate: "content.translate",
  extractBody: "content.extract-body",
  group: "events.group",
  jevShadow: "events.jev-shadow",
  digest: "events.digest",
  fetchSource: "sources.fetch",
  fetchXShard: "sources.fetch-x",
  mpCheck: "sources.mp",

  notifySelected: "notify.selected",
  republishSource: "publication.republish-source",

  prepareMedia: "media.prepare",
} as const;

type QueueOptions = NonNullable<Parameters<PgBoss["createQueue"]>[1]>;

export const MIN_QUEUE_DELETE_AFTER_SECONDS = 86_400;
export const RECEIPT_RECOVERY_QUEUES = [
  QUEUES.analyze, QUEUES.analyzeAi, QUEUES.analyzeStock, QUEUES.translate,
  QUEUES.extractBody, QUEUES.group, QUEUES.jevShadow, QUEUES.digest, QUEUES.notifySelected,
] as const;

/** Queue definitions in one place; created on first use by any process. */
export const QUEUE_OPTIONS: Record<string, QueueOptions> = {
  [QUEUES.analyze]: { policy: "short", retryLimit: 4, retryDelay: 30, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.analyzeAi]: { policy: "short", retryLimit: 4, retryDelay: 30, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.analyzeStock]: { policy: "short", retryLimit: 4, retryDelay: 30, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.translate]: { policy: "short", retryLimit: 3, retryDelay: 60, retryBackoff: true, expireInSeconds: 900 },
  [QUEUES.extractBody]: { policy: "short", retryLimit: 2, retryDelay: 120, expireInSeconds: 300 },
  [QUEUES.group]: { policy: "short", retryLimit: 4, retryDelay: 20, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.jevShadow]: { policy: "short", retryLimit: 0, expireInSeconds: 120 },
  [QUEUES.digest]: { policy: "short", retryLimit: 3, retryDelay: 60, retryBackoff: true, expireInSeconds: 900 },
  [QUEUES.fetchSource]: { policy: "short", retryLimit: 0, expireInSeconds: 600, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
  [QUEUES.fetchXShard]: { policy: "short", retryLimit: 0, expireInSeconds: 900, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
  [QUEUES.mpCheck]: { policy: "short", retryLimit: 3, retryDelay: 60, retryBackoff: true, expireInSeconds: 600 },
  [QUEUES.notifySelected]: { policy: "short", retryLimit: 0, expireInSeconds: 300 },
  [QUEUES.republishSource]: { policy: "short", retryLimit: 2, retryDelay: 60, expireInSeconds: 3600 },

  [QUEUES.prepareMedia]: { policy: "short", retryLimit: 1, retryDelay: 120, expireInSeconds: 600, deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS },
};

for (const name of RECEIPT_RECOVERY_QUEUES) QUEUE_OPTIONS[name]!.deleteAfterSeconds = 7 * 86_400;

const ensured = new Set<string>();

async function reconcileInternalRetention(b: PgBoss): Promise<void> {
  const queue = await b.getQueue("__pgboss__send-it");
  if (queue && queue.deleteAfterSeconds !== MIN_QUEUE_DELETE_AFTER_SECONDS) {
    await b.updateQueue(queue.name, { deleteAfterSeconds: MIN_QUEUE_DELETE_AFTER_SECONDS });
  }
}

export async function getBoss({ supervise = false } = {}): Promise<PgBoss> {
  if (supervise && !supervising) {
    supervising = true;
    ensured.clear();
  }
  if (boss) {
    if (supervise) await reconcileInternalRetention(boss);
    return boss;
  }
  starting ??= (async () => {
    const b = new PgBoss({ connectionString: config.databaseUrl, max: Number(process.env.BOSS_POOL_MAX || 4), schema: "pgboss", application_name: "aihot-jobs" });
    b.on("error", (err) => console.error("[pg-boss]", logError(err)));
    await b.start();
    if (supervising) await reconcileInternalRetention(b);
    boss = b;
    return b;
  })();
  return starting;
}

/**
 * Aborted when the process starts shutting down: long loops stop between items, and a paid call
 * already in flight is allowed to finish, so a deploy does not leave "outcome unknown" receipts.
 */
export const shutdownSignal = new AbortController();
/** The longest single paid call (a translation batch, 180 s) plus margin; systemd waits longer. */
export const STOP_TIMEOUT_MS = 195_000;

export async function stopBoss(): Promise<void> {
  shutdownSignal.abort();
  if (boss) await boss.stop({ graceful: true, timeout: STOP_TIMEOUT_MS });
  boss = null;
  starting = null;
  supervising = false;
  ensured.clear();
}

export async function ensureQueue(name: string, options: QueueOptions = QUEUE_OPTIONS[name] ?? {}): Promise<void> {
  if (ensured.has(name)) return;
  const b = await getBoss();
  const existing = await b.getQueue(name);
  if (!existing) await b.createQueue(name, options);
  else if (supervising && options.deleteAfterSeconds !== undefined && existing.deleteAfterSeconds !== options.deleteAfterSeconds) {
    // Only the worker applies retention changes; API readers/enqueuers leave existing queues alone.
    await b.updateQueue(name, { deleteAfterSeconds: options.deleteAfterSeconds });
  }
  ensured.add(name);
}

/** Enqueues a job. With `tx`, the job commits atomically with the caller's business write. */
export async function enqueue(name: string, data: object, options: SendOptions = {}, tx?: Db): Promise<string | null> {
  await ensureQueue(name);
  const b = await getBoss();
  if (tx) {
    const db = { executeSql: async (text: string, values?: unknown[]) => ({ rows: await tx.unsafe(text, (values ?? []) as never[]) }) };
    return b.send(name, data, { ...options, db });
  }
  return b.send(name, data, options);
}

// ---------------------------------------------------------------------------
// Scheduled task bookkeeping: every run leaves a row, so operators see the latest result.
// ---------------------------------------------------------------------------

export function logJobFailure(job: string, error: unknown, started: number): void {
  if (error instanceof BudgetExceededError) return;
  const err = logError(error);
  const sig = errorSignature({ scope: "worker", type: err.type, message: err.message, top: err.top });
  console.error(JSON.stringify({ level: "error", svc: "worker", msg: "job failed", job,
    ms: Math.round(performance.now() - started), sig, err }));
}

/** Preserve pg-boss's existing handler and retry semantics, adding diagnostics for thrown failures. */
export function work<T>(boss: PgBoss, name: string, options: WorkOptions, handler: (jobs: Job<T>[]) => Promise<unknown>) {
  return boss.work<T>(name, options, async jobs => {
    const started = performance.now();
    try { return await handler(jobs); }
    catch (error) {
      logJobFailure(name, error, started);
      throw error;
    }
  });
}

export async function recordRun<T>(job: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const [row] = await sql<{ id: number }[]>`INSERT INTO job_runs (job) VALUES (${job}) RETURNING id`;
  try {
    const result = await fn();
    const detail = result && typeof result === "object" ? result : { result };
    await sql`UPDATE job_runs SET status = 'ok', finished_at = now(), detail = ${sql.json(detail as never)} WHERE id = ${row!.id}`;
    return result;
  } catch (error) {
    // Budget exhaustion is an expected pause; keep failures for actual faults.
    const status = error instanceof BudgetExceededError ? "skipped" : "failed";
    logJobFailure(job, error, started);
    await sql`UPDATE job_runs SET status = ${status}, finished_at = now(), error = ${String(error).slice(0, 4000)} WHERE id = ${row!.id}`;
    throw error;
  }
}
