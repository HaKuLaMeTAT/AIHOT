import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { jevRequest } from "@aihot/backend/providers/jev";
import { BudgetExceededError, ReceiptUnknownError, ProviderRejectedError } from "@aihot/backend/providers/receipts";
import { enqueueJevShadow, jevRelationBody, runJevShadow } from "@aihot/backend/events/jev-shadow";
import { registerEventJobs } from "@aihot/backend/jobs/events";
import { QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import type { PgBoss } from "pg-boss";

const dir = await mkdtemp(path.join(tmpdir(), "jev-adapter-test-"));
const cli = path.join(dir, "fake.py");
const old = { ...process.env };
const oldEnabled = config.modelCallsEnabled;
let budget: { per_minute: number; per_hour: number; per_day: number };
before(async () => {
  [budget] = await sql<{ per_minute: number; per_hour: number; per_day: number }[]>`SELECT per_minute,per_hour,per_day FROM budgets WHERE service='jev'`;
  await sql`UPDATE budgets SET per_minute=1000,per_hour=1000,per_day=1000 WHERE service='jev'`;
  process.env.JEV_CLI_PATH = cli;
  process.env.JEV_PROJECT = "test-project";
  await writeFile(cli, `import json, os, sys
from pathlib import Path
body = json.load(sys.stdin)
assert '--project' in sys.argv and 'test-project' in sys.argv
assert 'DATABASE_URL' not in os.environ and 'LLM_API_KEY' not in os.environ and 'WECHAT_APP_SECRET' not in os.environ
log = Path(__file__).with_suffix('.log')
with log.open('a') as out: out.write('sent\\n')
state = body.get('state')
if state == 'unknown':
 print(json.dumps({'ok':False,'error':{'code':'outcome_unknown','message':'safe'}}))
elif state == 'rejected':
 print(json.dumps({'ok':False,'error':{'code':'provider_rejected','status':429}}))
else:
 print(json.dumps({'ok':True,'response':{'model':body['model'],'answers':{'relation':{'type':'choice','choice':'SAME_OCCURRENCE','confidence':.8,'probabilities':{'SAME_OCCURRENCE':.85,'SAME_STORY':.05,'UNRELATED':.05,'ROUNDUP':.05}}},'usage':{'input_tokens':120,'output_tokens':10}}}))
`);
});
after(async () => {
  Object.keys(process.env).filter(k => !(k in old)).forEach(k => delete process.env[k]);
  Object.assign(process.env, old);
  config.modelCallsEnabled = oldEnabled;
  await stopBoss();
  await sql`UPDATE budgets SET per_minute=${budget.per_minute},per_hour=${budget.per_hour},per_day=${budget.per_day} WHERE service='jev'`;
  await closeDb();
  await rm(dir, { recursive: true, force: true });
});

const report = { title: "一次公开发布", source: "test", firstParty: true, at: null, summary: "公开测试资料" };
const ask = (subject: string, state?: string) => jevRequest({ body: { ...jevRelationBody(report, report), ...(state ? { state } : {}) }, subject, purpose: "jev_group_shadow", promptVersion: "test-v1", reference: { relation: "SAME_OCCURRENCE" } });
const calls = async () => { try { return (await readFile(path.join(dir, "fake.log"), "utf8")).trim().split("\n").length; } catch { return 0; } };

test("Jev uses project receipts, strips unrelated secrets and reuses completed responses", async () => {
  config.modelCallsEnabled = true;
  process.env.LLM_API_KEY = "fake-unused-secret";
  process.env.WECHAT_APP_SECRET = "fake-unused-secret";
  const subject = `jev:${tag()}`;
  const first = await ask(subject);
  const second = await ask(subject);
  assert.equal(second.reused, true);
  assert.equal(second.receiptId, first.receiptId);
  const [row] = await sql`SELECT status,service,usage,request FROM receipts WHERE id=${first.receiptId}`;
  assert.equal(row.status, "completed");
  assert.equal(row.service, "jev");
  assert.equal(row.usage.input_tokens, 120);
  assert.deepEqual(row.request.reference, { relation: "SAME_OCCURRENCE" });
});

test("the project model valve and Jev budget stop calls before the shared process starts", async () => {
  const count = await calls();
  config.modelCallsEnabled = false;
  await assert.rejects(ask(`off:${tag()}`), /disabled/);
  config.modelCallsEnabled = true;
  await sql`UPDATE budgets SET per_minute=0 WHERE service='jev'`;
  try { await assert.rejects(ask(`limit:${tag()}`), BudgetExceededError); }
  finally { await sql`UPDATE budgets SET per_minute=1000 WHERE service='jev'`; }
  assert.equal(await calls(), count);
});

test("an unknown shared result stays unknown locally and is not sent twice", async () => {
  const subject = `unknown:${tag()}`;
  const count = await calls();
  await assert.rejects(ask(subject, "unknown"), /outcome_unknown/);
  await assert.rejects(ask(subject, "unknown"), ReceiptUnknownError);
  assert.equal(await calls(), count + 1);
});

test("an explicit shared rejection records a failed project attempt", async () => {
  const subject = `reject:${tag()}`;
  await assert.rejects(ask(subject, "rejected"), ProviderRejectedError);
  const [row] = await sql`SELECT status FROM receipts WHERE subject=${subject}`;
  assert.equal(row.status, "failed");
});

test("shadow mode is opt-in and stores measurements without changing event membership", async () => {
  const job = { subject: `shadow:${tag()}`, body: jevRelationBody(report, report), reference: { relation: "SAME_OCCURRENCE" as const, confidence: .9 } };
  process.env.JEV_SHADOW_ENABLED = "false";
  const count = await calls();
  assert.deepEqual(await runJevShadow(job), { verdict: "disabled" });
  assert.equal(await calls(), count);
  process.env.JEV_SHADOW_ENABLED = "true";
  const [before] = await sql`SELECT count(*) AS n FROM fact_articles`;
  const result = await runJevShadow(job);
  const [after] = await sql`SELECT count(*) AS n FROM fact_articles`;
  assert.equal(result.verdict, "measured");
  assert.equal(result.agrees, true);
  assert.equal(after.n, before.n);
});

test("a malformed shadow snapshot cannot fail the authoritative grouping caller", async () => {
  process.env.JEV_SHADOW_ENABLED = "true";
  const bad = { ...report, at: new Date("invalid") };
  assert.equal(await enqueueJevShadow(`bad:${tag()}`, bad, report, { relation: "UNRELATED", confidence: .9 }), false);
});

test("shadow worker registration failure leaves the core grouping and digest handlers registered", async () => {
  process.env.JEV_SHADOW_ENABLED = "true";
  const registered: string[] = [];
  const boss = { work: async (name: string) => {
    registered.push(name);
    if (name === QUEUES.jevShadow) throw new Error("local simulated registration failure");
  } } as unknown as PgBoss;
  await registerEventJobs(boss);
  assert.deepEqual(registered, [QUEUES.group, QUEUES.digest, QUEUES.jevShadow]);
});
