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
import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import {
  recordModelVerification,
  resolveRuntimeModel,
  type ClearModelOutageHook,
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
  now?: number;
  onVerified?: ClearModelOutageHook;
  fetchImpl?: typeof fetch;
}

const redactKey = (message: string, apiKey: string | undefined): string => {
  if (!apiKey || apiKey.length < 4) return message;
  return message.split(apiKey).join("***");
};

export async function testModelConfig(
  db: SqliteExecutor,
  env: Env,
  input: ModelConfigUpdate,
  options: TestModelConfigOptions = {},
): Promise<ModelTestResponse> {
  const start = Date.now();
  const now = options.now ?? Date.now();
  let resolved: Awaited<ReturnType<typeof resolveRuntimeModel>>;
  try {
    resolved = await resolveRuntimeModel(db, env, input, false, now);
  } catch (err) {
    return {
      ok: false,
      latency_ms: Math.max(0, Date.now() - start),
      model: "",
      reason: "not_configured",
      error: err instanceof Error ? err.message : "模型配置无效",
    };
  }

  const { view, modelEnv, apiKey } = resolved;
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
    if (options.recordVerification !== false && !(view.provider === "mock" && isMockAllowed(env))) {
      await recordModelVerification(
        db,
        env,
        input,
        {
          ok: response.ok,
          ...(response.reason !== undefined ? { reason: response.reason } : {}),
          ...(response.retry_after !== undefined ? { retry_after: response.retry_after } : {}),
        },
        now,
        options.onVerified,
      );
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
  const baseFetch: typeof fetch =
    options.fetchImpl ?? ((requestInput, init) => globalThis.fetch(requestInput, init));
  const capturingFetch: typeof fetch = async (requestInput, init) => {
    const res = await baseFetch(requestInput, init);
    capturedStatus = res.status;
    capturedHeaders = res.headers;
    try {
      capturedBody = (await res.clone().text()).slice(0, 8_192);
    } catch {
      capturedBody = "";
    }
    return res;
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
        onResponse: (response) => {
          capturedStatus = response.status;
        },
      },
    );

    if (capturedStatus >= 300) {
      const classified = classifyProviderFailure(
        capturedStatus,
        capturedBody,
        capturedHeaders,
        now,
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

    if (reply.stopReason === "error") {
      if (capturedStatus > 0 || capturedBody) {
        const classified = classifyProviderFailure(
          capturedStatus || 200,
          capturedBody,
          capturedHeaders,
          now,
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
      return finish({
        ok: false,
        reason: "unavailable",
        error: defaultMessageForReason("unavailable"),
      });
    }

    if (reply.stopReason !== "stop" && reply.stopReason !== "length") {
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
