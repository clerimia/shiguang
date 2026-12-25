import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyCommandRisk, classifyWriteRisk } from "../src/lib/machine-risk";
import {
  parseFeishuInboundText,
  verifyFeishuSignature,
  verifyFeishuWebhookToken,
} from "../src/services/feishu";
import { callMcpTool, listMcpTools } from "../src/services/mcp";
import type { ResolvedFeishuSecrets } from "../src/services/runtime-config";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("classifyCommandRisk", () => {
  it("allows read-only inspection commands without approval", () => {
    expect(classifyCommandRisk("ls -la")).toMatchObject({ level: "low", requiresApproval: false });
    expect(classifyCommandRisk("cat README.md")).toMatchObject({
      level: "low",
      requiresApproval: false,
    });
    expect(classifyCommandRisk("df -h")).toMatchObject({ level: "low", requiresApproval: false });
    expect(classifyCommandRisk("node -v")).toMatchObject({ level: "low", requiresApproval: false });
  });

  it("classifies medium workspace ops without blocking", () => {
    expect(classifyCommandRisk("python3 analyze.py")).toMatchObject({
      level: "medium",
      requiresApproval: false,
    });
    expect(classifyCommandRisk("mkdir -p reports")).toMatchObject({
      level: "medium",
      requiresApproval: false,
    });
  });

  it("requires approval for destructive, package, and system commands", () => {
    expect(classifyCommandRisk("rm -rf ./tmp")).toMatchObject({
      level: "critical",
      requiresApproval: true,
    });
    expect(classifyCommandRisk("systemctl restart nginx")).toMatchObject({
      level: "critical",
      requiresApproval: true,
    });
    expect(classifyCommandRisk("apt-get install -y jq")).toMatchObject({
      level: "high",
      requiresApproval: true,
    });
    expect(classifyCommandRisk("rm draft.txt")).toMatchObject({
      level: "high",
      requiresApproval: true,
    });
    expect(classifyCommandRisk("cat /etc/passwd")).toMatchObject({
      level: "critical",
      requiresApproval: true,
    });
  });
});

describe("classifyWriteRisk", () => {
  it("permits normal workspace writes and gates escapes / .env / script overwrites", () => {
    expect(classifyWriteRisk("notes/report.md")).toMatchObject({
      level: "low",
      requiresApproval: false,
    });
    expect(classifyWriteRisk("../escape.txt")).toMatchObject({
      level: "critical",
      requiresApproval: true,
    });
    expect(classifyWriteRisk("/etc/hosts")).toMatchObject({
      level: "critical",
      requiresApproval: true,
    });
    expect(classifyWriteRisk(".env.production")).toMatchObject({
      level: "high",
      requiresApproval: true,
    });
    expect(classifyWriteRisk("deploy.sh", true)).toMatchObject({
      level: "high",
      requiresApproval: true,
    });
  });
});

describe("Feishu helpers", () => {
  const secrets: ResolvedFeishuSecrets = {
    enabled: true,
    appId: "cli_test",
    appSecret: "sec_test",
    verificationToken: "tok_verify_123",
    encryptKey: "enc_key_456",
    allowedOpenId: "ou_owner",
  };

  it("verifies token and parses only p2p text messages", () => {
    expect(verifyFeishuWebhookToken({ token: "tok_verify_123" }, secrets)).toBe(true);
    expect(verifyFeishuWebhookToken({ token: "wrong" }, secrets)).toBe(false);

    const parsed = parseFeishuInboundText({
      header: { event_id: "ev_1", event_type: "im.message.receive_v1", token: "tok_verify_123" },
      event: {
        sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
        message: {
          message_id: "om_1",
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "  今天帮我整理一下周报  " }),
        },
      },
    });
    expect(parsed).toEqual({
      eventId: "ev_1",
      messageId: "om_1",
      chatId: "oc_1",
      senderOpenId: "ou_owner",
      text: "今天帮我整理一下周报",
    });

    // Group chat messages are ignored for single-user personal DM.
    expect(
      parseFeishuInboundText({
        header: { event_id: "ev_2", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
          message: {
            message_id: "om_2",
            chat_id: "oc_group",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "hi" }),
          },
        },
      }),
    ).toBeNull();
  });

  it("verifies SHA-256 webhook signature", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
    const raw = `1700000000nonce${secrets.encryptKey}${body}`;
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)),
    );
    const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(await verifyFeishuSignature(body, "1700000000", "nonce", hex, secrets.encryptKey)).toBe(
      true,
    );
    expect(
      await verifyFeishuSignature(body, "1700000000", "nonce", "deadbeef", secrets.encryptKey),
    ).toBe(false);
  });
});

describe("MCP client", () => {
  it("lists and calls tools over streamable HTTP and SSE", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params?: { name?: string } };
      if (body.method === "tools/list") {
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { tools: [{ name: "echo", description: "Echo text" }] },
          })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          result: { content: [{ type: "text", text: `called:${body.params?.name}` }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const server = {
      id: "mcp_1",
      name: "Demo",
      url: "https://mcp.example.test/rpc",
      transport: "streamable_http" as const,
      authHeader: "secret-tok",
    };
    const tools = await listMcpTools(server);
    expect(tools).toEqual([{ name: "echo", description: "Echo text" }]);
    const call = await callMcpTool(server, "echo", { msg: "hi" });
    expect(call).toEqual({ text: "called:echo", isError: false });
  });
});
