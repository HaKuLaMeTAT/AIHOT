import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { abandonReceipt, autoReleaseUnknownReceipts, releaseReceipt } from "@aihot/backend/admin/runs";
import { paidRequest } from "@aihot/backend/providers/receipts";
import { QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
after(async()=>{await stopBoss();await closeDb();});
test("releasing an actual analysis-step receipt requeues the failed article once",async()=>{
 const source=`recovery-${tag()}`;
 await sql`INSERT INTO sources(id,name,kind) VALUES(${source},'local recovery','rss')`;
 const {articleId}=await upsertMaterial({sourceId:source,url:`https://example.com/${tag()}`,title:'测试材料',bodyText:'本地测试正文',bodyStatus:'ok',via:'fetch'});
 const subject=`article:${articleId}@1`;
 await assert.rejects(paidRequest({service:'local-recovery',purpose:'score_article',subject,identity:{id:articleId}},()=>Promise.reject(new Error('lost after sending'))));
 await sql`UPDATE articles SET processing_state='failed' WHERE id=${articleId}`;
 const [r]=await sql<{id:number}[]>`SELECT id FROM receipts WHERE subject=${subject}`;
 const released=await releaseReceipt(r!.id,{billed:false,note:'local test confirms rejection'},'test');
 assert.equal(released!.requeued,true);
 const [a]=await sql<{processing_state:string}[]>`SELECT processing_state FROM articles WHERE id=${articleId}`;
 assert.equal(a!.processing_state,'new');
 await assert.rejects(releaseReceipt(r!.id,{billed:false,note:'twice'},'test'),/只有结果未知/);
});
test("releasing an urgency receipt retries the notification without reanalysing the article", async () => {
 const source=`urgent-recovery-${tag()}`;
 await sql`INSERT INTO sources(id,name,kind) VALUES(${source},'urgent recovery','rss')`;
 const {articleId}=await upsertMaterial({sourceId:source,url:`https://example.com/${tag()}`,title:'通知材料',bodyText:'原始正文',bodyStatus:'ok',via:'fetch'});
 await sql`UPDATE articles SET processing_state='analyzed' WHERE id=${articleId}`;
 const subject=`urgent:${articleId}:test-input`;
 await assert.rejects(paidRequest({service:'local-recovery',purpose:'notification_urgent',subject,identity:{id:articleId}},()=>Promise.reject(new Error('lost after sending'))));
 const [r]=await sql<{id:number}[]>`SELECT id FROM receipts WHERE subject=${subject}`;
 const released=await releaseReceipt(r.id,{billed:false,note:'local notification test'},'test');
 assert.equal(released!.requeued,true);
 const [a]=await sql<{processing_state:string}[]>`SELECT processing_state FROM articles WHERE id=${articleId}`;
 assert.equal(a.processing_state,'analyzed');
 await assert.rejects(releaseReceipt(r.id,{billed:false,note:'twice'},'test'),/只有结果未知/);
});

test("recovered AI and stock analysis stays in its own channel queue", async () => {
 const previous=process.env.ANALYZE_CHANNELS_ENABLED;
 process.env.ANALYZE_CHANNELS_ENABLED='true';
 try {
  for(const channel of ['ai','stock'] as const) {
   const source=`${channel==='stock'?'stock-':''}channel-recovery-${tag()}`;
   await sql`INSERT INTO sources(id,name,kind) VALUES(${source},'channel recovery','rss')`;
   const {articleId}=await upsertMaterial({sourceId:source,url:`https://example.com/${tag()}`,title:'恢复测试',bodyText:'原始正文',bodyStatus:'ok',via:'fetch'});
   const subject=`article:${articleId}@1`;
   await assert.rejects(paidRequest({service:'local-recovery',purpose:'score_article',subject,identity:{id:articleId}},()=>Promise.reject(new Error('lost after sending'))));
   await sql`UPDATE articles SET processing_state='failed' WHERE id=${articleId}`;
   const [r]=await sql<{id:number}[]>`SELECT id FROM receipts WHERE subject=${subject}`;
   assert.equal((await releaseReceipt(r.id,{billed:false,note:'local channel test'},'test'))!.requeued,true);
   const jobs=await sql<{name:string}[]>`SELECT name FROM pgboss.job WHERE data->>'articleId'=${articleId}`;
   assert.deepEqual(jobs.map(j=>j.name),[channel==='ai'?QUEUES.analyzeAi:QUEUES.analyzeStock]);
  }
 } finally { if(previous===undefined)delete process.env.ANALYZE_CHANNELS_ENABLED;else process.env.ANALYZE_CHANNELS_ENABLED=previous; }
});

test("releasing grouping receipts resumes grouping of an already analyzed article", async () => {
 for(const purpose of ['group_article','group_review','group_signal']) {
  const source=`group-recovery-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind) VALUES(${source},'group recovery','rss')`;
  const {articleId}=await upsertMaterial({sourceId:source,url:`https://example.com/${tag()}`,title:'同一次模型发布的报道',bodyText:'原始正文',bodyStatus:'ok',via:'fetch'});
  await sql`UPDATE articles SET processing_state='analyzed',grouped_at=now() WHERE id=${articleId}`;
  const subject=`article:${articleId}${purpose==='group_review'?':fact:123':''}`;
  await assert.rejects(paidRequest({service:'local-recovery',purpose,subject,identity:{id:articleId}},()=>Promise.reject(new Error('lost grouping response'))));
  const [r]=await sql<{id:number}[]>`SELECT id FROM receipts WHERE subject=${subject}`;
  assert.equal((await releaseReceipt(r.id,{billed:false,note:'local grouping test'},'test'))!.requeued,true);
  const [a]=await sql`SELECT processing_state FROM articles WHERE id=${articleId}`;
  assert.equal(a.processing_state,'analyzed');
  const jobs=await sql`SELECT name,data FROM pgboss.job WHERE data->>'articleId'=${articleId}`;
  assert.deepEqual(jobs.map(j=>({name:j.name,data:j.data})),[{name:QUEUES.group,data:{articleId}}]);
  await assert.rejects(releaseReceipt(r.id,{billed:false,note:'twice'},'test'),/只有结果未知/);
 }
});

test("automatic release requeues an exhausted grouping review once without reanalysis", async () => {
 const source=`auto-group-recovery-${tag()}`;
 await sql`INSERT INTO sources(id,name,kind) VALUES(${source},'automatic group recovery','rss')`;
 const {articleId}=await upsertMaterial({sourceId:source,url:`https://example.com/${tag()}`,title:'日报归组恢复',bodyText:'原始正文',bodyStatus:'ok',via:'fetch'});
 await sql`UPDATE articles SET processing_state='analyzed',grouped_at=now() WHERE id=${articleId}`;
 const subject=`article:${articleId}:fact:123`;
 await assert.rejects(paidRequest({service:'local-recovery',purpose:'group_review',subject,identity:{id:articleId}},()=>Promise.reject(new Error('lost review after sending'))));
 const [r]=await sql<{id:number}[]>`SELECT id FROM receipts WHERE subject=${subject}`;
 await sql`UPDATE receipts SET updated_at=now()-interval '31 minutes' WHERE id=${r.id}`;
 await autoReleaseUnknownReceipts();
 const jobs=await sql`SELECT id,name FROM pgboss.job WHERE data->>'articleId'=${articleId}`;
 assert.equal(jobs.length,1);
 assert.equal(jobs[0].name,QUEUES.group);
 await autoReleaseUnknownReceipts();
 assert.deepEqual(await sql`SELECT id,name FROM pgboss.job WHERE data->>'articleId'=${articleId}`,jobs);
 assert.equal((await sql`SELECT processing_state FROM articles WHERE id=${articleId}`)[0].processing_state,'analyzed');
 assert.equal((await sql`SELECT count(*)::int AS n FROM receipt_attempts WHERE receipt_id=${r.id}`)[0].n,1);
});

test("abandonment preserves the unknown charge and prevents recovery and duplicate calls", async () => {
  const source = `abandon-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind) VALUES(${source},'local recovery','rss')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.com/${tag()}`, title: "历史文章", via: "fetch" });
  const request = { service: "local-recovery", purpose: "prefilter_article", subject: `article:${articleId}@1`, identity: { articleId } };
  let calls = 0;
  const send = async () => { calls++; throw new Error("lost after sending"); };
  await assert.rejects(paidRequest(request, send));
  const [row] = await sql`SELECT id, updated_at::text AS version FROM receipts WHERE subject = ${request.subject}`;
  const id = row!.id;
  await sql`UPDATE articles SET processing_state='failed', processing_error=${`receipt ${id} outcome unknown`} WHERE id=${articleId}`;
  const input = { note: "stale item", version: row!.version };
  await assert.rejects(abandonReceipt(id, { ...input, version: "stale" }, "test"));
  await assert.rejects(abandonReceipt(id, { ...input, note: " " }, "test"));
  assert.equal((await abandonReceipt(id, input, "test")).skipped, true);
  await assert.rejects(abandonReceipt(id, input, "test"));
  await assert.rejects(releaseReceipt(id, { billed: false, note: "retry" }, "test"));
  await autoReleaseUnknownReceipts(Date.now() + 3600_000);
  await assert.rejects(paidRequest(request, send));
  assert.equal(calls, 1);
  const [check] = await sql`SELECT r.status, a.status AS attempt, ar.processing_state, l.reason
    FROM receipts r JOIN receipt_attempts a ON a.receipt_id=r.id JOIN articles ar ON ar.id=${articleId}
    JOIN audit_log l ON l.subject=${`receipt:${id}`} AND l.action='receipt.abandon' WHERE r.id=${id}`;
  assert.deepEqual({ ...check }, { status: "unknown", attempt: "unknown", processing_state: "skipped", reason: input.note });
});
