import type {
  ConnectionTestResponse,
  ConnectorTest,
  ModelTestResponse,
  ModelConfigUpdate,
} from "@shiguang/shared";
import { createShiguangModels, resolveModelRef } from "../agent/pi-providers";
import type { Env } from "../env";
import { runtimeConnectors, runtimeModel } from "./runtime-config";
import { tavilySearch } from "./web";
import { connectorFetch } from "./connector-fetch";

async function timed(probe: () => Promise<string | undefined>): Promise<ConnectionTestResponse> {
  const start = Date.now();
  const error = await probe().catch(() => "连接失败，请检查配置后重试");
  return { ok: !error, latency_ms: Math.max(0, Date.now() - start), ...(error ? { error } : {}) };
}

export async function testModel(env: Env, input: ModelConfigUpdate): Promise<ModelTestResponse> {
  const { view, modelEnv } = await runtimeModel(env, input);
  const result = await timed(async () => {
    if (view.provider === "mock") return;
    if (!view.configured) return "请配置模型密钥";
    const models = createShiguangModels(modelEnv);
    const ref = resolveModelRef(modelEnv, "balanced");
    const model = models.getModel(ref.provider, ref.modelId);
    if (!model) return "模型不可用";
    let status = 0;
    const reply = await models.completeSimple(
      model,
      {
        messages: [{ role: "user", content: "1", timestamp: Date.now() }],
      },
      {
        maxTokens: 1,
        signal: AbortSignal.timeout(15000),
        onResponse: (response) => {
          status = response.status;
        },
      },
    );
    if (status >= 300) return `模型服务返回 ${status}`;
    if (reply.stopReason !== "stop" && reply.stopReason !== "length") return "模型服务响应无效";
  });
  return { ...result, model: view.model };
}

interface Domain {
  name: string;
  id: string;
  status: string;
  capabilities?: { sending: string };
}

async function checkDomain(key: string, email: string) {
  const domain = email.split("@")[1]?.toLowerCase();
  const url = new URL("https://api.resend.com/domains");
  const signal = AbortSignal.timeout(15000);
  while (true) {
    const response = await connectorFetch(url.href, {
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${key}` },
      signal,
    });
    if (!response.ok) return `邮件服务返回 ${response.status}`;
    const { data, has_more } = await response.json<{ data: Domain[]; has_more?: boolean }>();
    if (
      data.some(
        (item) =>
          item.name.toLowerCase() === domain &&
          item.status === "verified" &&
          (!item.capabilities || item.capabilities.sending === "enabled"),
      )
    )
      return;
    const last = data.at(-1)?.id;
    if (!has_more || !last || last === url.searchParams.get("after"))
      return "发件域名未验证或未获发送权限";
    url.searchParams.set("after", last);
  }
}

export async function testConnector(env: Env, input: ConnectorTest) {
  const { connector, ...fields } = input;
  const config = await runtimeConnectors(env, { [connector]: fields });
  return timed(async () => {
    if (config.view[connector].error) return "请重新录入密钥";
    if (connector === "email") {
      if (!config.emailKey) return "请配置邮件密钥";
      return checkDomain(config.emailKey, config.view.email.from_email);
    }
    if (!config.searchKey) return "请配置搜索密钥";
    await tavilySearch(config.searchKey, "test", 1);
  });
}
