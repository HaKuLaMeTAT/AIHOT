import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { recordRun } from "@aihot/backend/jobs/queue";
import { BudgetExceededError } from "@aihot/backend/providers/receipts";

after(closeDb);

test("budget exhaustion is skipped while actual failures remain failed", async () => {
  for (const [error, status] of [
    [new BudgetExceededError("codex", "ai hour", 600), "skipped"],
    [new BudgetExceededError("codex", "stock day", 3600), "skipped"],
    [new Error("actual failure"), "failed"],
  ] as const) {
    const job = `budget-${tag()}`;
    await assert.rejects(recordRun(job, async () => { throw error; }), error);
    const [run] = await sql`SELECT status, error, finished_at FROM job_runs WHERE job = ${job}`;
    assert.equal(run.status, status);
    assert.equal(run.error, String(error));
    assert.ok(run.finished_at);
  }
});
