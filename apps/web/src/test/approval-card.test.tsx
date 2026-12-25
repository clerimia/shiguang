import type { OutboxMessage } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageView } from "../components/MessageView";
import { ToastProvider } from "../components/toast";

const now = "2026-12-23T06:00:00.000Z";

const makeApprovalMessage = (status: "pending" | "approved" = "pending"): OutboxMessage => ({
  id: "msg_1",
  target_channel: "chat",
  channel: "web",
  parts: [
    {
      type: "approval_request",
      approval_id: "apr_1",
      tool_name: "machine.exec",
      action_summary: "清理临时构建缓存",
      risk_level: "high",
      status,
      expires_at: "2026-12-25T06:00:00.000Z",
      payload: { command: "rm -rf ./tmp/build" },
      editable_fields: [
        { key: "command", label: "命令", type: "text", value: "rm -rf ./tmp/build" },
      ],
    },
  ],
  lineage: {
    turn_id: "turn_1",
    trigger_type: "user_message",
    trigger_source: "chat",
    origin_message_id: null,
    source_channel: "web",
    is_final: false,
  },
  notified: true,
  dispatch_status: "sent",
  created_at: now,
});

describe("Generic ApprovalPart", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders tool name, monospace command preview, and resolves on 允许", async () => {
    let resolvedBody: unknown = null;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (String(input) === "/api/approvals/apr_1/resolve" && init?.method === "POST") {
          resolvedBody = JSON.parse(String(init.body));
          return new Response(
            JSON.stringify({ accepted: true, event_id: "evt_1", session_id: "main" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <MessageView message={makeApprovalMessage("pending")} />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(container.textContent).toContain("清理临时构建缓存");
    expect(container.textContent).toContain("machine.exec");
    expect(container.textContent).toContain("rm -rf ./tmp/build");

    const allowBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("允许"),
    )!;
    await act(async () => allowBtn.click());

    await vi.waitFor(() => expect(resolvedBody).toBeTruthy());
    expect(resolvedBody).toMatchObject({
      decision: "approve",
      edited_params: { command: "rm -rf ./tmp/build" },
    });
  });
});
