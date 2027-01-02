import type { McpTransport } from "@shiguang/shared";
import { connectorFetch } from "./connector-fetch";

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpServerConnection {
  id: string;
  name: string;
  url: string;
  transport: McpTransport;
  authHeader?: string | null;
}

interface JsonRpcResponse<T> {
  jsonrpc?: string;
  id?: number | string;
  result?: T;
  error?: { code?: number; message?: string };
}

const parseMaybeSseJson = <T>(raw: string, contentType: string): JsonRpcResponse<T> => {
  if (contentType.includes("text/event-stream")) {
    const lines = raw.split(/\r?\n/);
    let lastData = "";
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const chunk = line.slice(5).trim();
        if (chunk && chunk !== "[DONE]") lastData = chunk;
      }
    }
    if (!lastData) throw new Error("MCP SSE 响应为空");
    return JSON.parse(lastData) as JsonRpcResponse<T>;
  }
  return JSON.parse(raw) as JsonRpcResponse<T>;
};

const mcpRpcCall = async <T>(
  server: McpServerConnection,
  method: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<T> => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (server.authHeader?.trim()) {
    const header = server.authHeader.trim();
    headers.authorization = /^(?:Bearer|Basic)\s+/i.test(header) ? header : `Bearer ${header}`;
  }
  const response = await connectorFetch(server.url, {
    method: "POST",
    // A 307/308 can resend a side-effecting request to another receiver.
    redirect: method === "tools/call" ? "manual" : "follow",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params,
    }),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
      : AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`MCP 服务返回 ${response.status}`);
  }
  const raw = await response.text();
  const parsed = parseMaybeSseJson<T>(raw, response.headers.get("content-type") ?? "");
  if (parsed.error) {
    throw new Error(parsed.error.message || `MCP 错误 ${parsed.error.code ?? ""}`);
  }
  if (parsed.result === undefined) {
    throw new Error("MCP 响应缺少 result");
  }
  return parsed.result;
};

export const listMcpTools = async (server: McpServerConnection): Promise<McpToolDescriptor[]> => {
  const result = await mcpRpcCall<{ tools?: McpToolDescriptor[] }>(server, "tools/list", {});
  return Array.isArray(result.tools) ? result.tools : [];
};

export const callMcpTool = async (
  server: McpServerConnection,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> => {
  const result = await mcpRpcCall<{
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  }>(server, "tools/call", { name: toolName, arguments: args }, signal);
  const text = Array.isArray(result.content)
    ? result.content
        .map((item) => (typeof item.text === "string" ? item.text : JSON.stringify(item)))
        .join("\n")
    : JSON.stringify(result);
  return { text, isError: Boolean(result.isError) };
};

export const testMcpServer = async (
  server: McpServerConnection,
): Promise<{ ok: boolean; tools: McpToolDescriptor[]; error?: string }> => {
  try {
    const tools = await listMcpTools(server);
    return { ok: true, tools };
  } catch (error) {
    return {
      ok: false,
      tools: [],
      error: error instanceof Error ? error.message : "MCP 连接失败",
    };
  }
};
