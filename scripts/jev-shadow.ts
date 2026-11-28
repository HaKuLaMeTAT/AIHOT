// Read-only status by default. --probe queues one public, synthetic pair for the worker to measure.
import { parseArgs } from "node:util";
import { closeDb, sql } from "@aihot/backend/db";
import { enqueueJevShadow } from "@aihot/backend/events/jev-shadow";
import { JEV_REVIEW_MIN_CONFIDENCE, JEV_STORY_DEVELOPMENT_MIN_CONFIDENCE } from "@aihot/backend/events/review";
import { stopBoss } from "@aihot/backend/jobs/queue";

const { values } = parseArgs({ options: { probe: { type: "boolean", default: false } } });
try {
  if (values.probe) {
    if (process.env.JEV_GROUP_REVIEW_ENABLED === "true") throw new Error("Formal review is enabled; the shadow probe is disabled");
    if (process.env.JEV_SHADOW_ENABLED !== "true") throw new Error("Enable JEV_SHADOW_ENABLED before queuing the probe");
    const report = { title: "ExampleCo releases ExampleModel 1", source: "synthetic public probe", firstParty: true,
      at: new Date("2026-10-20T00:00:00Z"), summary: "ExampleCo released ExampleModel 1 through its public API today. This is synthetic test data." };
    const queued = await enqueueJevShadow("jev:synthetic-probe:v1", report, report, { relation: "SAME_OCCURRENCE", confidence: 1 });
    if (!queued) throw new Error("Jev probe enqueue failed; inspect worker and queue configuration");
    console.log(JSON.stringify({ action: "probe-enqueued", subject: "jev:synthetic-probe:v1" }));
  }
  const receipts = await sql`SELECT status, count(*)::int AS count FROM receipts WHERE service='jev' GROUP BY status ORDER BY status`;
  const comparisons = await sql`SELECT
    count(*)::int AS measured,
    count(*) FILTER (WHERE response->'answers'->'relation'->>'choice'=request->'reference'->>'relation')::int AS agreed
    FROM receipts WHERE service='jev' AND purpose='jev_group_shadow' AND status='completed' AND subject <> 'jev:synthetic-probe:v1'`;
  const budget = await sql`SELECT per_minute,per_hour,per_day FROM budgets WHERE service='jev'`;
  const formal = await sql`SELECT purpose,status,count(*)::int AS count,
    count(*) FILTER (WHERE status='completed' AND response->'answers'->'relation'->>'choice' IN ('SAME_OCCURRENCE','SAME_STORY','UNRELATED','ROUNDUP')
      AND (response->'answers'->'relation'->>'confidence')::numeric >= CASE
        WHEN purpose='jev_group_story_review' AND response->'answers'->'relation'->>'choice'='SAME_STORY'
          THEN coalesce((request->'context'->>'sameStoryMinConfidence')::numeric, ${JEV_REVIEW_MIN_CONFIDENCE})
        ELSE ${JEV_REVIEW_MIN_CONFIDENCE} END)::int AS eligible
    FROM receipts WHERE service='jev' AND purpose IN ('jev_group_review','jev_group_story_review') GROUP BY purpose,status ORDER BY purpose,status`;
  console.log(JSON.stringify({ formalReviewEnabled: process.env.JEV_GROUP_REVIEW_ENABLED === "true", minConfidence: JEV_REVIEW_MIN_CONFIDENCE,
    storyDevelopmentMinConfidence: JEV_STORY_DEVELOPMENT_MIN_CONFIDENCE, shadowEnabled: process.env.JEV_SHADOW_ENABLED === "true" && process.env.JEV_GROUP_REVIEW_ENABLED !== "true", budget: budget[0] ?? null, formal,
    receipts, comparisons: comparisons[0], note: "agreement measures model consistency, not human-labelled accuracy; synthetic probe excluded" }));
} finally {
  await stopBoss();
  await closeDb();
}
