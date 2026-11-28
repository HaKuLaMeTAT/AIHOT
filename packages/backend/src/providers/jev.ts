// Generic native Jev requests via the shared user installation. This project keeps its own receipts.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { access } from "node:fs/promises";
import { z } from "zod";
import { config } from "../config.ts";
import { sql } from "../db.ts";
import { sha256, stableJson } from "../lib/ids.ts";
import { completeReceipt, logicalKeyFor, paidRequest, ProviderRejectedError, type ReceiptRequest } from "./receipts.ts";

export interface JevRequest {
  model: string;
  state: unknown;
  questions: Record<string, { type: "choice" | "score" | "noul"; instructions: unknown; criteria?: unknown }>;
}

const AnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("choice"), choice: z.string(), confidence: z.number().min(0).max(1), probabilities: z.record(z.string(), z.number().min(0).max(1)) }),
  z.object({ type: z.literal("score"), score: z.number().finite(), confidence: z.number().min(0).max(1), probabilities: z.record(z.string(), z.number().min(0).max(1)), legend: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) }),
]);
export const JevResponseSchema = z.object({
  model: z.string(), answers: z.record(z.string(), AnswerSchema),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});

export async function sharedJevRequest(body: JevRequest, requestId: string): Promise<z.infer<typeof JevResponseSchema>> {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "LANG", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "JEV_CONFIG_DIR", "JEV_STATE_DIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const cli = process.env.JEV_CLI_PATH || join(homedir(), ".local/share/jev/jev.py");
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("python3", [cli, "request", "--project", process.env.JEV_PROJECT || "aihot", "--id", requestId], { env, stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 45_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (Buffer.byteLength(output) > 2 * 1024 * 1024) child.kill("SIGTERM");
    });
    child.once("error", () => { clearTimeout(timer); reject(new ProviderRejectedError("Shared Jev Python launcher is unavailable", null, false)); });
    child.stdin.on("error", () => {});
    child.once("close", () => { clearTimeout(timer); resolve(output); });
    child.stdin.end(JSON.stringify(body));
  });
  let envelope: { ok: boolean; response?: unknown; error?: { code?: string; message?: string; status?: number | null } };
  try { envelope = JSON.parse(stdout); }
  catch { throw new Error("Shared Jev returned no valid receipt envelope; inspect the global ledger before retrying"); }
  if (!envelope.ok) {
    const error = envelope.error;
    const code = error?.code || "outcome_unknown";
    const safeMessage = `Shared Jev: ${code}`;
    if (["disabled", "not_configured", "model_mismatch", "id_conflict", "invalid_request", "budget_exceeded", "provider_rejected"].includes(code)) {
      throw new ProviderRejectedError(safeMessage, error?.status ?? null, code === "budget_exceeded" || error?.status === 429 || error?.status === 529);
    }
    throw new Error(safeMessage);
  }
  const response = JevResponseSchema.parse(envelope.response);
  if (response.model !== body.model || stableJson(Object.keys(response.answers).sort()) !== stableJson(Object.keys(body.questions).sort())) {
    throw new Error("Shared Jev returned mismatched model or question ids");
  }
  return response;
}

export async function jevRequest(opts: { body: JevRequest; purpose: string; subject: string; promptVersion: string; reference?: unknown; context?: Record<string, unknown> }) {
  if (!config.modelCallsEnabled) throw new ProviderRejectedError("Model calls are disabled (MODEL_CALLS_ENABLED=false)", null, false);
  try { await access(process.env.JEV_CLI_PATH || join(homedir(), ".local/share/jev/jev.py")); }
  catch { throw new ProviderRejectedError("Shared Jev is not installed; run integrations/jev/install.py", null, false); }
  const project = process.env.JEV_PROJECT || "aihot";
  const request: ReceiptRequest = {
    service: "jev", model: opts.body.model, purpose: opts.purpose, subject: opts.subject,
    identity: { project, subject: opts.subject, promptVersion: opts.promptVersion, body: sha256(stableJson(opts.body)) },
    requestSummary: { project, promptVersion: opts.promptVersion, bodyHash: sha256(stableJson(opts.body)), reference: opts.reference ?? null,
      ...(opts.context ? { context: opts.context } : {}) },
  };
  const receipt = await paidRequest(request, async () => {
    const response = await sharedJevRequest(opts.body, logicalKeyFor(request));
    return { response, usage: response.usage };
  });
  const response = JevResponseSchema.parse(receipt.response);
  await completeReceipt(sql, receipt.receiptId);
  return { ...receipt, response };
}
