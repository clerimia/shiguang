import type { ArtifactRevisionSummary, Task, TaskDetail } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { clearPendingHandoff, readPendingHandoff, writePendingHandoff } from "../lib/handoff";
import { RoutineDetailPage } from "../pages/RoutineDetailPage";
import { TaskDetailPage } from "../pages/TaskDetailPage";

const now = "2026-12-24T06:00:00.000Z";

const makeTask = (overrides: Partial<Task> = {}): Task => ({
  id: "task_1",
  kind: "one_off",
  title: "调研工具",
  prompt: "调研三款知识库工具",
  status: "running",
  source: "agent_delegation",
  source_channel: "web",
  effort: "medium",
  origin_channel: "web",
  target_channel: "web",
  is_system: false,
  expected_outputs: [],
  triggers: [],
  schedule: null,
  latest_run_id: "run_1",
  latest_conclusion: null,
  turn_id: null,
  origin_message_id: null,
  has_unseen_result: false,
  created_at: now,
  updated_at: now,
  ...overrides,
});

const makeDetail = (task: Task, artifacts: ArtifactRevisionSummary[] = []): TaskDetail => ({
  task,
  runs: [
    {
      id: "run_1",
      task_id: task.id,
      conversation_id: 1,
      status:
        task.status === "done" ? "done" : task.status === "cancelled" ? "cancelled" : "running",
      trigger_type: "background_task",
      trigger_source: "chat",
      source_channel: "web",
      turn_id: null,
      origin_message_id: null,
      conclusion: task.latest_conclusion,
      artifact_refs: artifacts.map((a) => ({ artifact_id: a.artifact_id, version: a.version })),
      has_unseen_result: false,
      started_at: now,
      completed_at: task.status === "done" ? now : null,
      updated_at: now,
    },
  ],
  latest_steps: [],
  artifacts,
  messages: [],
  user_messages: [],
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const setTextareaValue = (el: HTMLTextAreaElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("TaskDetailPage & RoutineDetailPage", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    clearPendingHandoff();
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
    clearPendingHandoff();
    vi.unstubAllGlobals();
  });

  it("renders TaskDetail.artifacts as revision summaries linking to ?v=N and sends source_artifact_refs", async () => {
    const revSummary: ArtifactRevisionSummary = {
      id: "rev_task_1",
      artifact_id: "art_report",
      version: 1,
      title: "初版调研报告",
      type: "document",
      mime_type: "text/markdown",
      language: null,
      summary: "",
      base_version: null,
      r2_key: null,
      download_url: null,
      size_bytes: 512,
      sha256: null,
      change_note: "v1",
      task_id: "task_1",
      run_id: "run_1",
      source_machine_path: null,
      created_at: now,
    };
    writePendingHandoff([
      { id: "art_report", kind: "artifact", preview: "初版调研报告", version: 1 },
      { id: "mom_1", kind: "moment", preview: "某条拾光" },
    ]);

    const replies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (String(input) === "/api/tasks/task_1/reply" && init?.method === "POST") {
          replies.push(JSON.parse(String(init.body)));
          return jsonResponse({ accepted: true, event_id: "evt_ref", session_id: "task_1" });
        }
        return jsonResponse(makeDetail(makeTask({ status: "done" }), [revSummary]));
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/tasks/task_1"]}>
            <ToastProvider>
              <Routes>
                <Route path="/tasks/:id" element={<TaskDetailPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("初版调研报告"));
    expect(container.textContent).toContain("交付");
    expect(container.textContent).not.toContain("产出物");
    const link = container.querySelector('a[href="/artifacts/art_report?v=1"]');
    expect(link).toBeTruthy();
    expect(link?.textContent).toContain("v1");

    const textarea = container.querySelector("textarea")!;
    await act(async () => setTextareaValue(textarea, "基于第一版继续补充"));
    const sendBtn = container.querySelector("button[aria-label='发送']") as HTMLButtonElement;
    await act(async () => sendBtn.click());

    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({
      text: "基于第一版继续补充",
      source_artifact_refs: [{ artifact_id: "art_report", version: 1 }],
    });
    // Non-artifact handoff items remain untouched.
    await vi.waitFor(() =>
      expect(readPendingHandoff()).toEqual([{ id: "mom_1", kind: "moment", preview: "某条拾光" }]),
    );
  });

  it("shows steer/enqueue selector while running and submits selected strategy", async () => {
    const replies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (String(input) === "/api/tasks/task_1/reply" && init?.method === "POST") {
          replies.push(JSON.parse(String(init.body)));
          return jsonResponse({ accepted: true, event_id: "evt_1", session_id: "task_1" });
        }
        return jsonResponse(makeDetail(makeTask({ status: "running" })));
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/tasks/task_1"]}>
            <ToastProvider>
              <Routes>
                <Route path="/tasks/:id" element={<TaskDetailPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("立即纠偏"));
    const enqueueTab = [...container.querySelectorAll("[role='radio']")].find((el) =>
      el.textContent?.includes("完成后追加"),
    ) as HTMLElement;
    expect(enqueueTab).toBeTruthy();

    await act(async () => enqueueTab.click());
    const textarea = container.querySelector("textarea")!;
    await act(async () => setTextareaValue(textarea, "顺便补一版摘要"));

    const sendBtn = container.querySelector("button[aria-label='发送']") as HTMLButtonElement;
    await act(async () => sendBtn.click());

    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({ text: "顺便补一版摘要", strategy: "enqueue" });
  });

  it("allows replying to a done one-off task to reopen it", async () => {
    const replies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (String(input) === "/api/tasks/task_1/reply" && init?.method === "POST") {
          replies.push(JSON.parse(String(init.body)));
          return jsonResponse({ accepted: true, event_id: "evt_2", session_id: "task_1" });
        }
        return jsonResponse(
          makeDetail(
            makeTask({
              status: "done",
              latest_conclusion: { kind: "success", summary: "已完成调研" },
            }),
          ),
        );
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/tasks/task_1"]}>
            <ToastProvider>
              <Routes>
                <Route path="/tasks/:id" element={<TaskDetailPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("已完成调研"));
    const textarea = container.querySelector("textarea")!;
    expect(textarea).toBeTruthy();
    await act(async () => setTextareaValue(textarea, "再补充价格对比"));

    const sendBtn = container.querySelector("button[aria-label='发送']") as HTMLButtonElement;
    await act(async () => sendBtn.click());

    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({ text: "再补充价格对比", strategy: "steer" });
  });

  it("updates target_channel and effort on RoutineDetailPage and hides Delete for system tasks", async () => {
    const patches: unknown[] = [];
    const systemTask = makeTask({
      id: "sys_morning_briefing",
      kind: "routine",
      title: "早间简报",
      is_system: true,
      target_channel: "web",
      effort: "medium",
      schedule: {
        crons: ["0 8 * * *"],
        times: ["08:00"],
        timezone: "Asia/Shanghai",
        status: "active",
        once: false,
        next_run_at: now,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (String(input) === "/api/tasks/sys_morning_briefing" && init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body)));
          return jsonResponse(systemTask);
        }
        return jsonResponse(makeDetail(systemTask));
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/routines/sys_morning_briefing"]}>
            <ToastProvider>
              <Routes>
                <Route path="/routines/:id" element={<RoutineDetailPage />} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await vi.waitFor(() => expect(container.textContent).toContain("早间简报"));
    expect(container.textContent).not.toContain("删除定时任务");

    const feishuBtn = [...container.querySelectorAll("[role='radio']")].find(
      (el) => el.textContent?.trim() === "飞书",
    ) as HTMLElement;
    await act(async () => feishuBtn.click());
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ target_channel: "feishu" });

    const highBtn = [...container.querySelectorAll("[role='radio']")].find(
      (el) => el.textContent?.trim() === "高",
    ) as HTMLElement;
    await act(async () => highBtn.click());
    await vi.waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ effort: "high" });
  });
});
