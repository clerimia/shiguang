import type { SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { truncate } from "../lib/text";
import { connectorFetch } from "./connector-fetch";
import { resolveSearchConfig } from "./runtime-config";

const MAX_HTML_BYTES = 2_000_000;

export const fetchPageText = async (rawUrl: string): Promise<string> => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("URL 不合法");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("只支持 http/https 页面");
  const response = await fetch(url.toString(), {
    headers: {
      "user-agent": "ShiGuangAgent/1.0 (+personal assistant; read-only)",
      accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`页面返回 ${response.status}`);
  const buffer = await response.arrayBuffer();
  const slice = buffer.byteLength > MAX_HTML_BYTES ? buffer.slice(0, MAX_HTML_BYTES) : buffer;
  const text = new TextDecoder().decode(slice);
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("html")) return truncate(text, 12_000);
  const { htmlToText } = await import("../lib/text");
  return truncate(htmlToText(text), 12_000);
};

interface TavilyResult {
  title?: string;
  url?: string;
  content?: string;
}

interface TavilyResponse {
  results?: TavilyResult[];
  error?: string;
}

export async function tavilySearch(key: string, query: string, limit: number) {
  const response = await connectorFetch("https://api.tavily.com/search", {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      query,
      max_results: limit,
      search_depth: "basic",
    }),
  }).catch(() => null);
  if (!response) throw new Error("搜索服务连接失败");
  if (!response.ok) throw new Error(`搜索服务返回 ${response.status}`);
  const data = await response.json<TavilyResponse>().catch(() => null);
  if (!Array.isArray(data?.results) || data.error) throw new Error("搜索服务响应无效");
  return data.results;
}

export const searchWeb = async (db: SqliteExecutor, env: Env, query: string): Promise<string> => {
  const { view, apiKey } = await resolveSearchConfig(db, env);
  if (view.error) return "请重新录入搜索密钥。";
  if (!view.enabled || !apiKey) {
    return "联网搜索未启用。可以改用 web_fetch 读取已知 URL。";
  }
  const results = await tavilySearch(apiKey, query, 5);
  if (results.length === 0) return "没有搜索到结果。";
  return results
    .map(
      (result, index) =>
        `${index + 1}. ${result.title ?? "(无标题)"}\n   ${result.url ?? ""}\n   ${truncate(result.content ?? "", 400)}`,
    )
    .join("\n");
};
