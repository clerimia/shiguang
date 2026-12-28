import type {
  ConnectionTestResponse,
  ModelConfigUpdate,
  ModelTestResponse,
  ModelUnavailableReason,
} from "@shiguang/shared";
import {
  classifyProviderFailure,
  createShiguangModels,
  defaultMessageForReason,
  isMockAllowed,
  resolveModelRef,
} from "../agent/pi-providers";
import { getConfigRow } from "../durable/repos/settings";
import type { SqliteDatabase } from "../durable/sqlite";
import type { Env } from "../env";
import {
  MODEL_OUTAGE_STATE_KEY,
  recordModelVerification,
  resolveRuntimeModel,
  type ModelVerificationResult,
} from "./runtime-config";

async function timed(
  probe: () => Promise<{ detail?: string; error?: string } | undefined>,
): Promise<ConnectionTestResponse> {
  const start = Date.now();
  try {
    const res = await probe();
    const ok = !res?.error;
    return {
      ok,
      latency_ms: Math.max(0, Date.now() - start),
      ...(res?.detail ? { detail: res.detail } : {}),
      ...(res?.error ? { error: res.error } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      latency_ms: Math.max(0, Date.now() - start),
      error: err instanceof Error ? err.message : "连接失败，请检查配置后重试",
    };
  }
}

export interface TestModelConfigOptions {
  recordVerification?: boolean;
  now?: number | (() => number);
  onRecorded?: (result: ModelVerificationResult) => Promise<void>;
  fetchImpl?: typeof fetch;
}

const MAX_PROBE_RESPONSE_BYTES = 8_192;

async function readProbeBody(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let remaining = MAX_PROBE_RESPONSE_BYTES;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), truncated: false };
      if (value.byteLength > remaining) {
        text += decoder.decode(value.subarray(0, remaining));
        void reader.cancel().catch(() => undefined);
        return { text, truncated: true };
      }
      text += decoder.decode(value, { stream: true });
      remaining -= value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

const redactKey = (message: string, apiKey: string | undefined): string => {
  if (!apiKey || apiKey.length < 4) return message;
  return message.split(apiKey).join("***");
};

export async function testModelConfig(
  db: SqliteDatabase,
  env: Env,
  input: ModelConfigUpdate,
  options: TestModelConfigOptions = {},
): Promise<ModelTestResponse> {
  const start = Date.now();
  const { now: timeSource } = options;
  const clock = typeof timeSource === "function" ? timeSource : () => timeSource ?? Date.now();
  const now = clock();
  let observation;
  try {
    observation = await db.transaction(async (tx) => ({
      model: await resolveRuntimeModel(tx, env, input, false, now),
      outage: await getConfigRow(tx, MODEL_OUTAGE_STATE_KEY),
    }));
  } catch (err) {
    return {
      ok: false,
      latency_ms: Math.max(0, Date.now() - start),
      model: "",
      reason: "not_configured",
      error: err instanceof Error ? err.message : "模型配置无效",
    };
  }

  const { view, modelEnv, apiKey } = observation.model;
  const finish = async (result: {
    ok: boolean;
    detail?: string;
    error?: string;
    reason?: ModelUnavailableReason;
    retry_after?: number;
  }): Promise<ModelTestResponse> => {
    const response: ModelTestResponse = {
      ok: result.ok,
      latency_ms: Math.max(0, Date.now() - start),
      model: view.model,
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.error ? { error: redactKey(result.error, apiKey) } : {}),
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.retry_after !== undefined ? { retry_after: result.retry_after } : {}),
    };
    if (options.recordVerification !== false && view.provider !== "mock" && view.configured) {
      const recorded = await recordModelVerification(db, env, observation, result, clock());
      if (recorded) await options.onRecorded?.(result);
    }
    return response;
  };

  if (view.provider === "mock") {
    if (!isMockAllowed(env)) {
      return finish({
        ok: false,
        reason: "not_configured",
        error: "当前环境不允许使用模拟模型",
      });
    }
    return finish({ ok: true, detail: "模拟模型就绪" });
  }

  if (!view.configured || !view.base_url) {
    return finish({
      ok: false,
      reason: "not_configured",
      error: defaultMessageForReason("not_configured"),
    });
  }

  let capturedStatus = 0;
  let capturedHeaders: Headers | undefined;
  let capturedBody = "";
  let truncated = false;
  const baseFetch: typeof fetch =
    options.fetchImpl ?? ((requestInput, init) => globalThis.fetch(requestInput, init));
  const capturingFetch: typeof fetch = async (requestInput, init) => {
    const res = await baseFetch(requestInput, init);
    capturedStatus = res.status;
    capturedHeaders = res.headers;
    if (!res.body) return res;
    ({ text: capturedBody, truncated } = await readProbeBody(res.body));
    return new Response(capturedBody, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };

  try {
    const models = createShiguangModels(modelEnv);
    const ref = resolveModelRef(modelEnv, "balanced");
    const model = models.getModel(ref.provider, ref.modelId);
    if (!model) {
      return finish({
        ok: false,
        reason: "invalid_model",
        error: defaultMessageForReason("invalid_model"),
      });
    }
    const reply = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: "1", timestamp: now }] },
      {
        maxTokens: 1,
        signal: AbortSignal.timeout(15_000),
        fetch: capturingFetch,
      },
    );

    if (capturedStatus >= 300 || reply.stopReason === "error") {
      const classified = classifyProviderFailure(
        capturedStatus || 200,
        capturedBody,
        capturedHeaders,
        clock(),
      );
      return finish({
        ok: false,
        reason: classified.reason,
        ...(classified.retryAfterSec !== undefined
          ? { retry_after: classified.retryAfterSec }
          : {}),
        error: defaultMessageForReason(classified.reason),
      });
    }

    if (truncated || (reply.stopReason !== "stop" && reply.stopReason !== "length")) {
      return finish({
        ok: false,
        reason: "unavailable",
        error: "模型服务响应无效",
      });
    }
    return finish({ ok: true, detail: `已连接 ${view.model}` });
  } catch {
    return finish({
      ok: false,
      reason: "unavailable",
      error: defaultMessageForReason("unavailable"),
    });
  }
}

export { timed };
