import type { OutboxMessage } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageView } from "../components/MessageView";
import { ToastProvider } from "../components/toast";

const now = "2026-12-24T06:00:00.000Z";

const makeQuestionMessage = (taskId?: string | null): OutboxMessage => ({
  id: "msg_q_1",
  target_channel: "chat:web",
  channel: "web",
  parts: [
    {
      type: "question",
      text: "需要导出为哪种格式？",
      options: ["Markdown", "CSV"],
      ...(taskId !== undefined ? { task_id: taskId, run_id: "run_1" } : {}),
    },
  ],
  lineage: {
    turn_id: "turn_1",
    trigger_type: "background_task",
    trigger_source: "task:task_42",
    origin_message_id: null,
    source_channel: "web",
    is_final: false,
  },
  notified: true,
  dispatch_status: "sent",
  created_at: now,
});

describe("QuestionPart", () => {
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

  it("calls api.replyTask directly when clicking an option on a child task question", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(
          JSON.stringify({ accepted: true, event_id: "evt_1", session_id: "task_42" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <MessageView message={makeQuestionMessage("task_42")} />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const csvButton = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "CSV",
    );
    expect(csvButton).toBeTruthy();

    await act(async () => csvButton!.click());

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/api/tasks/task_42/reply");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toMatchObject({ text: "CSV", strategy: "steer" });
    expect(calls.some((c) => c.url.includes("/api/chat/send"))).toBe(false);
    expect(container.textContent).toContain("已回复");
  });

  it("submits custom typed reply to api.replyTask without waking chat", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        calls.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(
          JSON.stringify({ accepted: true, event_id: "evt_2", session_id: "task_42" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <MessageView message={makeQuestionMessage("task_42")} />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const input = container.querySelector("input")!;
    const form = container.querySelector("form")!;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      nativeSetter.call(input, "两种都要");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/api/tasks/task_42/reply");
    expect(calls[0]?.body).toMatchObject({ text: "两种都要", strategy: "steer" });
  });

  it("renders static options without reply controls when task_id is absent", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <MessageView message={makeQuestionMessage()} />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector("input")).toBeNull();
    const questionButtons = [...container.querySelectorAll("button")].filter(
      (btn) => btn.getAttribute("data-slot") !== "toast-close",
    );
    expect(questionButtons).toHaveLength(0);
    expect(container.textContent).toContain("Markdown");
    expect(container.textContent).toContain("CSV");
  });
});
