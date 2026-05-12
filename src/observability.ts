import { appendFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import type { ZodType } from "zod";

const LOG_PATH = resolve(process.cwd(), "logs/observability.jsonl");
mkdirSync(dirname(LOG_PATH), { recursive: true });

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const DEFAULT_MODEL = process.env.OPENAI_MODEL ?? "gpt-4o-2024-08-06";

export type LlmCallArgs<T> = {
  stage: string;
  system: string;
  user: string;
  schema: ZodType<T>;
  schemaName: string;
  model?: string;
  temperature?: number;
};

export type LlmCallResult<T> = {
  data: T;
  callId: string;
  model: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  latencyMs: number;
};

export async function llmCall<T>(args: LlmCallArgs<T>): Promise<LlmCallResult<T>> {
  const {
    stage,
    system,
    user,
    schema,
    schemaName,
    model = DEFAULT_MODEL,
    temperature = 0.1,
  } = args;

  const callId = randomBytes(4).toString("hex");
  const messages = [
    { role: "system" as const, content: system },
    { role: "user" as const, content: user },
  ];
  const startedAt = Date.now();

  const completion = await client.chat.completions.parse({
    model,
    messages,
    temperature,
    response_format: zodResponseFormat(schema, schemaName),
  });

  const latencyMs = Date.now() - startedAt;
  const choice = completion.choices[0];
  if (!choice?.message?.parsed) {
    throw new Error(`[llm:${stage}] OpenAI returned no parsed output. refusal=${choice?.message?.refusal ?? "none"}`);
  }

  const usage = {
    promptTokens: completion.usage?.prompt_tokens ?? 0,
    completionTokens: completion.usage?.completion_tokens ?? 0,
    totalTokens: completion.usage?.total_tokens ?? 0,
  };

  const logEntry = {
    ts: new Date().toISOString(),
    call_id: callId,
    stage,
    model,
    temperature,
    prompt_messages: messages,
    response: choice.message.parsed,
    usage: {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
    },
    latency_ms: latencyMs,
  };
  appendFileSync(LOG_PATH, JSON.stringify(logEntry) + "\n", "utf8");

  process.stderr.write(
    `[llm] call=${callId} stage=${stage} model=${model} tokens=${usage.promptTokens}→${usage.completionTokens} latency=${latencyMs}ms\n`,
  );

  return { data: choice.message.parsed as T, callId, model, usage, latencyMs };
}
