import { tag, stub, enableLocalModelStub } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { reviewReports } from "@aihot/backend/events/review";
import { enqueueJevShadow, jevRelationBody, runJevShadow } from "@aihot/backend/events/jev-shadow";
import { groupArticle, consolidate } from "@aihot/backend/events/group";
import { lexicalSimilarity } from "@aihot/backend/events/relate";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { stopBoss } from "@aihot/backend/jobs/queue";

const dir = await mkdtemp(path.join(tmpdir(), "jev-review-test-"));
const cli = path.join(dir, "fake.py");
const oldEnv = { ...process.env };
const oldEnabled = config.modelCallsEnabled;
const source = `jev-review-${tag()}`;
let budget: { per_minute: number; per_hour: number; per_day: number };
let pairHits = 0;
const provider = await stub((_hit, req) => {
  const body = JSON.parse(req.body);
  const user = body.messages[1].content as string;
  const pair = user.includes("报道 A");
  if (pair) pairHits++;
  const answer = pair
    ? { a: "a", b: "b", relation: "SAME_STORY", confidence: .95, difference: "separate development" }
    : { query: "query", decisions: [...user.matchAll(/【候选 (C\d+)】/g)].map(m => ({ id: m[1], relation: "SAME_OCCURRENCE", confidence: .95, note: "same" })) };
  return { choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
});
before(async () => {
  [budget] = await sql<typeof budget[]>`SELECT per_minute,per_hour,per_day FROM budgets WHERE service='jev'`;
  await sql`UPDATE budgets SET per_minute=1000,per_hour=1000,per_day=1000 WHERE service='jev'`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${source},'Jev review test','rss','T1','editorial','2100-01-01')`;
  process.env.JEV_CLI_PATH = cli;
  process.env.JEV_PROJECT = "test-project";
  process.env.JEV_GROUP_REVIEW_ENABLED = "true";
  process.env.JEV_SHADOW_ENABLED = "false";
  process.env.GROUP_MODEL = process.env.GROUP_REVIEW_MODEL = "deepseek-flash";
  process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
  process.env.DEEPSEEK_API_KEY = "test-key";
  await enableLocalModelStub(provider.url);
  await writeFile(cli, `import json, sys
from pathlib import Path
body = json.load(sys.stdin)
with Path(__file__).with_suffix('.log').open('a') as out: out.write('sent\\n')
text = body['state']['a']
if 'unknown-result' in text:
 print(json.dumps({'ok':False,'error':{'code':'outcome_unknown'}}))
elif 'provider-rejected' in text:
 print(json.dumps({'ok':False,'error':{'code':'provider_rejected','status':429}}))
else:
 choice = 'UNRELATED' if 'unrelated' in text else 'SAME_STORY' if 'development' in text else 'ROUNDUP' if 'roundup' in text else 'INVALID' if 'invalid-relation' in text else 'SAME_OCCURRENCE'
 confidence = .85 if 'at-boundary' in text else .84 if 'below-boundary' in text else .88 if 'low-confidence' in text else .96
 print(json.dumps({'ok':True,'response':{'model':body['model'],'answers':{'relation':{'type':'choice','choice':choice,'confidence':confidence,'probabilities':{choice:1}}},'usage':{'input_tokens':120,'output_tokens':10}}}))
`);
});
after(async () => {
  for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
  Object.assign(process.env, oldEnv);
  config.modelCallsEnabled = oldEnabled;
  await provider.close();
  await stopBoss();
  await sql`UPDATE budgets SET per_minute=${budget.per_minute},per_hour=${budget.per_hour},per_day=${budget.per_day} WHERE service='jev'`;
  await closeDb();
  await rm(dir, { recursive: true, force: true });
});
const report = (title: string) => ({ title, source: "public test", firstParty: true, at: null, summary: "public evidence" });
const calls = async () => { try { return (await readFile(path.join(dir, "fake.log"), "utf8")).trim().split("\n").length; } catch { return 0; } };

test("formal Jev reviews replace the old provider, persist inputs and reuse the same paid receipt", async () => {
  const subject = `formal:${tag()}`;
  const oldHits = pairHits, oldCalls = await calls();
  const first = await reviewReports(subject, report("release"), report("release"), "group_review");
  const again = await reviewReports(subject, report("release"), report("release"), "group_review");
  assert.equal(first.relation, "SAME_OCCURRENCE");
  assert.equal(first.receiptId, again.receiptId);
  assert.equal(await calls(), oldCalls + 1);
  assert.equal(pairHits, oldHits);
  const [row] = await sql`SELECT service,purpose,request FROM receipts WHERE id=${first.receiptId}`;
  assert.equal(row.service, "jev");
  assert.equal(row.purpose, "jev_group_review");
  assert.equal(row.request.context.minConfidence, .9);
  assert.match(row.request.context.input.a, /release/);
});

test("confident unrelated and development verdicts are authoritative without forcing a merge", async () => {
  const hits = pairHits;
  assert.equal((await reviewReports(`negative:${tag()}`, report("unrelated"), report("release"), "group_review")).relation, "UNRELATED");
  assert.equal((await reviewReports(`story:${tag()}`, report("development"), report("release"), "group_story_review")).relation, "SAME_STORY");
  assert.equal(pairHits, hits);
});

test("only Jev story developments use the inclusive .85 threshold", async () => {
  for (const [purpose, title, expectedService] of [
    ["group_story_review", "development at-boundary", "jev"],
    ["group_story_review", "development below-boundary", "deepseek"],
    ["group_story_review", "low-confidence release", "deepseek"],
    ["group_story_review", "low-confidence unrelated", "deepseek"],
    ["group_story_review", "low-confidence roundup", "deepseek"],
    ["group_review", "low-confidence development", "deepseek"],
  ] as const) {
    const subject = `threshold:${tag()}`;
    const result = await reviewReports(subject, report(title), report("release"), purpose);
    const [row] = await sql`SELECT service FROM receipts WHERE id=${result.receiptId}`;
    assert.equal(row.service, expectedService, `${purpose}: ${title}`);
    const [jev] = await sql`SELECT request FROM receipts WHERE subject=${subject} AND service='jev'`;
    assert.equal(jev.request.context.minConfidence, .9);
    assert.equal(jev.request.context.sameStoryMinConfidence, purpose === "group_story_review" ? .85 : undefined);
  }
});

test("low confidence and invalid relation use the existing independent review with cached fallback", async () => {
  for (const title of ["low-confidence", "invalid-relation"]) {
    const subject = `fallback:${tag()}`, hits = pairHits;
    const first = await reviewReports(subject, report(title), report("release"), "group_review");
    const again = await reviewReports(subject, report(title), report("release"), "group_review");
    assert.equal(first.relation, "SAME_STORY");
    assert.equal(again.receiptId, first.receiptId);
    assert.equal(pairHits, hits + 1);
    const [row] = await sql`SELECT service FROM receipts WHERE id=${first.receiptId}`;
    assert.equal(row.service, "deepseek");
  }
});

test("unknown Jev outcomes fall back while staying unknown and are not bought again on recovery", async () => {
  const subject = `unknown:${tag()}`, count = await calls();
  await reviewReports(subject, report("unknown-result"), report("release"), "group_review");
  await reviewReports(subject, report("unknown-result"), report("release"), "group_review");
  assert.equal(await calls(), count + 1);
  const [row] = await sql`SELECT status,attempts FROM receipts WHERE service='jev' AND subject=${subject}`;
  assert.equal(row.status, "unknown");
  assert.equal(row.attempts, 1);
});

test("Jev rejection and budget exhaustion fall back without bypassing its budget", async () => {
  const first = await reviewReports(`reject:${tag()}`, report("provider-rejected"), report("release"), "group_review");
  assert.equal(first.relation, "SAME_STORY");
  const count = await calls();
  await sql`UPDATE budgets SET per_minute=0 WHERE service='jev'`;
  try {
    assert.equal((await reviewReports(`budget:${tag()}`, report("release"), report("release"), "group_review")).relation, "SAME_STORY");
    assert.equal(await calls(), count);
  } finally { await sql`UPDATE budgets SET per_minute=1000 WHERE service='jev'`; }
});

test("formal mode overrides shadow mode, and disabling formal review restores the old provider", async () => {
  process.env.JEV_SHADOW_ENABLED = "true";
  const job = { subject: `shadow:${tag()}`, body: jevRelationBody(report("a"), report("b")), reference: { relation: "SAME_OCCURRENCE" as const, confidence: 1 } };
  const count = await calls();
  assert.equal(await enqueueJevShadow(job.subject, report("a"), report("b"), job.reference), false);
  assert.deepEqual(await runJevShadow(job), { verdict: "disabled" });
  assert.equal(await calls(), count);
  process.env.JEV_SHADOW_ENABLED = "false";
  process.env.JEV_GROUP_REVIEW_ENABLED = "false";
  try {
    const hits = pairHits;
    assert.equal((await reviewReports(`disabled:${tag()}`, report(`disabled-${tag()}`), report("release"), "group_review")).relation, "SAME_STORY");
    assert.equal(pairHits, hits + 1);
    assert.equal(await calls(), count);
  } finally { process.env.JEV_GROUP_REVIEW_ENABLED = "true"; }
});

test("the model valve also stops the fallback; a failed review never manufactures merge permission", async () => {
  const count = await calls(), hits = pairHits;
  config.modelCallsEnabled = false;
  try {
    await assert.rejects(reviewReports(`off:${tag()}`, report("release"), report("release"), "group_review"), /disabled/);
    assert.equal(await calls(), count);
    assert.equal(pairHits, hits);
  } finally { config.modelCallsEnabled = true; }
});

async function makeRoot(title: string) {
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.com/${tag()}`, title, bodyText: "test", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected,output)
    VALUES (${articleId},1,'rule','pass','ai-models',${title},'',80,false,'{}')`;
  await publishArticle(articleId);
  const [story] = await sql`INSERT INTO stories (public_id,title,first_report_at,latest_at) VALUES (${randomUUID()},${title},now(),now()) RETURNING id`;
  const [fact] = await sql`INSERT INTO facts (public_id,story_id,title) VALUES (${`f-${tag()}`},${story.id},${title}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact.id},${articleId},'report')`;
  return { articleId, storyId: Number(story.id), factId: Number(fact.id) };
}

test("article grouping honors Jev's veto instead of joining the recalled fact", async () => {
  const prefix = `unrelated-${tag()}-甲乙丙丁戊己`;
  const root = await makeRoot(prefix + "庚辛壬癸子丑寅卯");
  const title = prefix + "辰巳午未申酉戌亥";
  const similarity = lexicalSimilarity(title + "。", prefix + "庚辛壬癸子丑寅卯。");
  assert.ok(similarity >= .6 && similarity < .85, `must exercise pair review: ${similarity}`);
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.com/${tag()}`, title, bodyText: "test", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected,output)
    VALUES (${articleId},1,'rule','pass','ai-models',${title},'',80,false,'{}')`;
  await publishArticle(articleId);
  const result = await groupArticle(articleId);
  assert.equal(result.verdict, "new-story");
  assert.notEqual(result.factId, root.factId);
  const rows = await sql`SELECT service,purpose,response FROM receipts WHERE subject=${`article:${articleId}:fact:${root.factId}`} AND purpose='jev_group_review'`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].response.answers.relation.choice, "UNRELATED");
  const fallback = await sql`SELECT id FROM receipts WHERE subject=${`article:${articleId}:fact:${root.factId}`} AND purpose='group_review'`;
  assert.equal(fallback.length, 0, "the article veto is authoritative even when other recalled roots need consolidation");
});

test("story consolidation uses Jev as the second judge and retains both-judge agreement", async () => {
  const a = await makeRoot(`unrelated first ${tag()}`), b = await makeRoot(`unrelated second ${tag()}`);
  const veto = await consolidate([a.storyId, b.storyId]);
  assert.equal(veto[0]?.merge, false);
  assert.equal(veto[0]?.second, "UNRELATED");
  const c = await makeRoot(`development at-boundary first ${tag()}`), d = await makeRoot(`development at-boundary second ${tag()}`);
  const hits = pairHits;
  const accept = await consolidate([c.storyId, d.storyId]);
  assert.equal(accept[0]?.merge, true);
  assert.equal(pairHits, hits + 1, "only the initial judge calls the original provider");
  const [row] = await sql`SELECT merged_into FROM stories WHERE id=${accept[0]!.from}`;
  assert.equal(Number(row.merged_into), accept[0]!.into);
});
