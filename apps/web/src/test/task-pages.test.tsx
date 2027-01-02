import type { ArtifactRef, Task, TaskDetail } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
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

const makeArtifact = (ref: ArtifactRef): TaskDetail["artifacts"][number] => ({
  id: ref.artifact_id,
  artifact_id: ref.artifact_id,
  title: "旧版报告",
  type: "document",
  mime_type: "text/plain",
  language: null,
  version: ref.version,
  size_bytes: 12,
  summary: "对应修订",
  base_version: ref.version === 1 ? null : ref.version - 1,
  r2_key: null,
  download_url: null,
  sha256: null,
  change_note: "test",
  task_id: "task_1",
  run_id: "run_1",
  source_machine_path: null,
  source_machine_id: null,
  created_at: now,
});

const makeDetail = (task: Task, refs: ArtifactRef[] = []): TaskDetail => ({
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
      artifact_refs: refs,
      has_unseen_result: false,
      started_at: now,
      completed_at: task.status === "done" ? now : null,
      updated_at: now,
    },
  ],
  latest_steps: [],
  artifacts: refs.map(makeArtifact),
  messages: [],
  user_messages: [],
});

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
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

  it("pins task output revisions and sends them as prior artifact refs", async () => {
    const replies: unknown[] = [];
    const ref = { artifact_id: "doc_1", version: 2 } satisfies ArtifactRef;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (String(input) === "/api/tasks/task_1/reply" && init?.method === "POST") {
          replies.push(JSON.parse(String(init.body)));
          return jsonResponse({ accepted: true, event_id: "evt_3", session_id: "task_1" });
        }
        return jsonResponse(makeDetail(makeTask(), [ref]));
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

    await vi.waitFor(() =>
      expect(container.querySelector('a[href="/artifacts/doc_1?v=2"]')).toBeTruthy(),
    );
    const textarea = container.querySelector("textarea")!;
    await act(async () => setTextareaValue(textarea, "继续补充"));
    const sendBtn = container.querySelector("button[aria-label='发送']") as HTMLButtonElement;
    await act(async () => sendBtn.click());

    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]).toMatchObject({ source_artifact_refs: [ref] });
    expect(replies[0]).not.toHaveProperty("prior_artifact_refs");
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
