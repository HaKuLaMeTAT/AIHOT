import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb } from "@aihot/backend/db";
import { ensureQueue, getBoss, stopBoss, QUEUES, QUEUE_OPTIONS, RECEIPT_RECOVERY_QUEUES, MIN_QUEUE_DELETE_AFTER_SECONDS } from "@aihot/backend/jobs/queue";

after(async () => { await stopBoss(); await closeDb(); });

test("only the worker reconciles retention, preserving recovery queues and active work", async () => {
  const boss = await getBoss();
  for (const name of [QUEUES.fetchSource, ...RECEIPT_RECOVERY_QUEUES]) {
    await boss.createQueue(name, QUEUE_OPTIONS[name]);
    await boss.updateQueue(name, { deleteAfterSeconds: 123 });
    await ensureQueue(name);
    assert.equal((await boss.getQueue(name))!.deleteAfterSeconds, 123, "ordinary enqueuers do not change retention");
  }
  const id = await boss.send(QUEUES.analyzeStock, { test: tag() });
  await getBoss({ supervise: true });
  for (const name of [QUEUES.fetchSource, ...RECEIPT_RECOVERY_QUEUES]) {
    await ensureQueue(name);
    assert.equal((await boss.getQueue(name))!.deleteAfterSeconds, name === QUEUES.fetchSource ? MIN_QUEUE_DELETE_AFTER_SECONDS : 7 * 86_400);
  }
  assert.ok(await boss.getJobById(QUEUES.analyzeStock, id!), "retention reconciliation does not remove queued work");
});
