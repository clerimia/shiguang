import type {
  ConnectionTestResponse,
  ModelConfigUpdate,
  ModelTestResponse,
} from "@shiguang/shared";
import { createShiguangModels, resolveModelRef } from "../agent/pi-providers";
import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { resolveRuntimeModel } from "./runtime-config";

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
): Promise<ModelTestResponse> {
  const { view, modelEnv } = await resolveRuntimeModel(db, env, input);
  const result = await timed(async () => {
    if (view.provider === "mock") return { detail: "模拟模型就绪" };
    if (!view.configured) return { error: "请配置模型密钥" };
    const models = createShiguangModels(modelEnv);
    const ref = resolveModelRef(modelEnv, "balanced");
    const model = models.getModel(ref.provider, ref.modelId);
    if (!model) return { error: "模型不可用" };
    let status = 0;
    const reply = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: "1", timestamp: Date.now() }] },
      {
        maxTokens: 1,
        signal: AbortSignal.timeout(15_000),
        onResponse: (response) => {
          status = response.status;
        },
      },
    );
    if (status >= 300) return { error: `模型服务返回 ${status}` };
    if (reply.stopReason !== "stop" && reply.stopReason !== "length") {
      return { error: "模型服务响应无效" };
    }
    return { detail: `已连接 ${view.model}` };
  });
  return { ...result, model: view.model };
}

export { timed };
