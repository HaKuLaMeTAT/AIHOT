import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { PgBoss, Job } from "pg-boss";
import { closeDb } from "@aihot/backend/db";
import { recordRun, work } from "@aihot/backend/jobs/queue";
import { BudgetExceededError } from "@aihot/backend/providers/receipts";
import { errorSignature, logError } from "@aihot/backend/lib/log-error";

after(closeDb);

test("scheduled and queued failures retain their error while logging safe, grouped diagnostics", async t => {
  const logged: string[] = [];
  t.mock.method(console, "error", (s: string) => logged.push(s));
  const error = new Error("row contains private-value");
  error.name = "PostgresError";
  error.stack = `PostgresError: row contains private-value\n    at load (file:///repo/packages/backend/src/jobs/content.ts:12:4)`;
  await assert.rejects(recordRun(`diagnostic-${tag()}`, async () => { throw error; }), e => e === error);
  let handler!: (jobs: Job<unknown>[]) => Promise<unknown>;
  const boss = { work: async (_name: string, _options: unknown, fn: typeof handler) => { handler = fn; return "worker"; } } as unknown as PgBoss;
  await work(boss, "test.queue", {}, async () => { throw error; });
  await assert.rejects(handler([]), e => e === error);
  assert.equal(logged.length, 2);
  for (const line of logged) {
    assert.ok(!line.includes("private-value"));
    const entry = JSON.parse(line);
    assert.equal(entry.err.message, "PostgreSQL request failed");
    assert.equal(entry.err.top, "packages/backend/src/jobs/content.ts:12:4");
    assert.match(entry.sig, /^[a-f0-9]{16}$/);
    assert.ok(entry.ms >= 0);
  }
  assert.equal(JSON.parse(logged[0]!).sig, JSON.parse(logged[1]!).sig);
  await work(boss, "test.queue", {}, async () => { throw new BudgetExceededError("codex", "day", 3600); });
  await assert.rejects(handler([]), BudgetExceededError);
  assert.equal(logged.length, 2, "an expected budget pause is not an error log");
  await work(boss, "test.queue", {}, async () => ({ done: true }));
  assert.deepEqual(await handler([]), { done: true });
});

test("error signatures normalize changing URLs and ids, including nested database errors", () => {
  const signature = (message: string) => errorSignature({ scope: "worker", type: "Error", message, top: "packages/backend/src/jobs/content.ts:12:4" });
  assert.equal(signature("HTTP 502 https://one.test/a?id=1"), signature("HTTP 503 https://two.test/b?id=2"));
  const cause = new Error("secret row"); cause.name = "PostgresError";
  assert.ok(!JSON.stringify(logError(new Error("read failed", { cause }))).includes("secret row"));
});
