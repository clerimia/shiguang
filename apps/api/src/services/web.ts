import type { Env } from "../env";
import { htmlToText, truncate } from "../lib/text";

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
      "user-agent": "ShiGuangAgent/0.1 (+personal assistant; read-only)",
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

export const searchWeb = async (env: Env, query: string): Promise<string> => {
  if (!env.TAVILY_API_KEY) {
    return "联网搜索未配置（缺少 TAVILY_API_KEY）。可以改用 web_fetch 读取已知 URL。";
  }
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      api_key: env.TAVILY_API_KEY,
      query,
      max_results: 5,
      search_depth: "basic",
    }),
  });
  const data = (await response.json()) as TavilyResponse;
  if (!response.ok) throw new Error(`搜索服务返回 ${response.status}：${data.error ?? ""}`);
  const results = data.results ?? [];
  if (results.length === 0) return "没有搜索到结果。";
  return results
    .map(
      (result, index) =>
        `${index + 1}. ${result.title ?? "(无标题)"}\n   ${result.url ?? ""}\n   ${truncate(result.content ?? "", 400)}`,
    )
    .join("\n");
};
