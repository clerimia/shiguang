import type {
  ConnectionTestResponse,
  ModelConfigUpdate,
  ModelTestResponse,
} from "@shiguang/shared";
import { createShiguangModels, resolveModelRef } from "../lib/model-providers";
import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { resolveRuntimeModel } from "./runtime-config";
import { modelFailureFrom, modelFailureMessages, type ModelFailure } from "./model-availability";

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

export async function testModelConfig(
  db: SqliteExecutor,
  env: Env,
  input: ModelConfigUpdate,
): Promise<ModelTestResponse & Partial<ModelFailure>> {
  const start = Date.now();
  let modelId = "";
  const result = () => ({ model: modelId, latency_ms: Math.max(0, Date.now() - start) });
  const fail = (failure: ModelFailure) => ({
    ...result(),
    ok: false,
    error: modelFailureMessages[failure.reason],
    ...failure,
  });
  try {
    const runtime = await resolveRuntimeModel(db, env, input);
    const { view, modelEnv } = runtime;
    modelId = view.model;
    if (view.provider === "mock") return { ...result(), ok: true, detail: "模拟模型就绪" };
    if (!view.configured) return fail({ reason: view.reason ?? "not_configured" });
    const draft = runtime.isDraft;
    const failure = await probeModel(modelEnv);
    if (!(await runtime.recordModelResult(failure, draft))) return fail({ reason: "unavailable" });
    if (failure) return fail(failure);
    return { ...result(), ok: true, detail: `已连接 ${view.model}` };
  } catch (error) {
    return fail(modelFailureFrom(error));
  }
}

async function probeModel(
  modelEnv: Awaited<ReturnType<typeof resolveRuntimeModel>>["modelEnv"],
): Promise<ModelFailure | undefined> {
  try {
    const models = createShiguangModels(modelEnv);
    const ref = resolveModelRef(modelEnv, "balanced");
    const model = models.getModel(ref.provider, ref.modelId);
    if (!model) return { reason: "invalid_model" };
    const reply = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: "1", timestamp: Date.now() }] },
      { maxTokens: 1, signal: AbortSignal.timeout(15_000) },
    );
    if (reply.stopReason !== "stop" && reply.stopReason !== "length")
      return modelFailureFrom(reply);
  } catch (error) {
    return modelFailureFrom(error);
  }
}

export { timed };
