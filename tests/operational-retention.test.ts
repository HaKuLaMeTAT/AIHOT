import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { completeReceipt, logicalKeyFor, paidRequest, pruneCompletedReceiptResponses } from "@aihot/backend/providers/receipts";
import { compactSentDeliveryPayloads } from "@aihot/backend/notify/deliver";

after(closeDb);
const old = new Date("2020-01-01");
const cutoff = new Date("2021-01-01");

test("completed HTTP and Codex answers remain reusable after compaction, with billing evidence intact", async () => {
  for (const service of ["codex", "deepseek"]) {
    const request = { service, purpose: "score_article", identity: { test: tag() } };
    const response = { id: "provider-id", choices: [{ message: { content: '{"score":80}', reasoning_content: "large private trace" }, finish_reason: "stop" }], usage: { total_tokens: 100 }, _latencyMs: 10 };
    const result = await paidRequest(request, async () => ({ response, requestId: "provider-id", usage: response.usage }));
    await completeReceipt(sql, result.receiptId);
    await sql`UPDATE receipts SET created_at=${old},completed_at=${old},updated_at=${old} WHERE id=${result.receiptId}`;
    const [before] = await sql`SELECT logical_key,request,usage,request_id,attempts FROM receipts WHERE id=${result.receiptId}`;
    const attempts = await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${result.receiptId}`;
    await pruneCompletedReceiptResponses(cutoff);
    const reused = await paidRequest(request, async () => { throw new Error("must not call provider again"); });
    assert.equal(reused.reused, true);
    assert.deepEqual(reused.response, { choices: [{ message: { content: '{"score":80}' }, finish_reason: "stop" }], usage: response.usage, _slimmed: true });
    assert.deepEqual((await sql`SELECT logical_key,request,usage,request_id,attempts FROM receipts WHERE id=${result.receiptId}`)[0], before);
    assert.deepEqual(await sql`SELECT * FROM receipt_attempts WHERE receipt_id=${result.receiptId}`, attempts);
  }
  assert.equal(await pruneCompletedReceiptResponses(cutoff), 0);
});

test("unsettled, recent, evaluation, embedding, Jev and collector receipts keep their whole response", async () => {
  const response = { choices: [{ message: { content: "original", reasoning_content: "keep" } }], answers: { relation: "SAME_STORY" } };
  for (const item of [
    ...["pending", "received", "unknown", "failed"].map(status => ({ status, service: "codex", purpose: "score_article", age: old })),
    ...["jev", "jina", "socialdata", "dajiala"].map(service => ({ status: "completed", service, purpose: "group_review", age: old })),
    ...["eval_selection", "embedding"].map(purpose => ({ status: "completed", service: "deepseek", purpose, age: old })),
    { status: "completed", service: "codex", purpose: "score_article", age: new Date() },
  ]) {
    const key = logicalKeyFor({ service: item.service, purpose: item.purpose, identity: tag() });
    await sql`INSERT INTO receipts(logical_key,service,purpose,status,response,created_at,updated_at,completed_at)
      VALUES(${key},${item.service},${item.purpose},${item.status},${sql.json(response)},${item.age},${item.age},${item.age})`;
    await pruneCompletedReceiptResponses(cutoff);
    assert.deepEqual((await sql`SELECT response FROM receipts WHERE logical_key=${key}`)[0].response, response, key);
  }
});

test("compaction spans batches without losing logical receipt identities", async () => {
  const prefix = tag();
  await sql`INSERT INTO receipts(logical_key,service,purpose,status,response,created_at,updated_at,completed_at)
    SELECT ${prefix}||':'||n, 'codex','score_article','completed',
      '{"choices":[{"message":{"content":"answer","reasoning_content":"trace"}}]}'::jsonb,${old},${old},${old}
    FROM generate_series(1,1003) AS n`;
  assert.equal(await pruneCompletedReceiptResponses(cutoff), 1003);
  assert.equal((await sql`SELECT count(*)::int AS n FROM receipts WHERE starts_with(logical_key,${prefix}) AND response->>'_slimmed'='true'`)[0].n, 1003);
  assert.equal(await pruneCompletedReceiptResponses(cutoff), 0);
});

test("delivery compaction preserves retries, unconfirmed WeChat payloads and callback evidence", async () => {
  const target = `retention-${tag()}`;
  await sql`INSERT INTO notify_targets(key,purpose,kind) VALUES(${target},'content','wechat_template')`;
  for (const [status, callback, archived] of [
    ["sent", "success", true], ["skipped", null, true], ["sent", null, false],
    ["sent", "system_failed", false], ["sent", "user_block", false],
    ["pending", null, false], ["sending", null, false], ["failed", null, false], ["unknown", null, false],
  ] as const) {
    const key = tag();
    const payload = { kind: "daily", title: "需要保留的消息" };
    const [row] = await sql`INSERT INTO deliveries(target_key,subject_kind,subject_id,dedupe_key,status,payload,updated_at,sent_at,wechat_message_id,wechat_delivery_status)
      VALUES(${target},'daily_report',${key},${key},${status},${sql.json(payload)},${old},${old},${key},${callback}) RETURNING id`;
    await compactSentDeliveryPayloads(cutoff);
    const [saved] = await sql`SELECT payload,status,dedupe_key,wechat_message_id,wechat_delivery_status FROM deliveries WHERE id=${row.id}`;
    assert.deepEqual(saved.payload, archived ? { _archived: true } : payload);
    assert.equal(saved.status, status);
    assert.equal(saved.dedupe_key, key);
    assert.equal(saved.wechat_message_id, key);
    assert.equal(saved.wechat_delivery_status, callback);
  }
  assert.equal(await compactSentDeliveryPayloads(cutoff), 0);
});
