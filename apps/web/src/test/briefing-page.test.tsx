import type {
  Bootstrap,
  BriefingListResponse,
  DiaryListResponse,
  ModelConfig,
} from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/toast";
import { BriefingPage } from "../pages/BriefingPage";

const now = "2026-12-20T02:00:00.000Z";

const makeBootstrap = (): Bootstrap => ({
  owner: {
    display_name: "小明",
    font_scale: "normal",
    updated_at: now,
  },
  bot: {
    name: "拾光",
    avatar: { kind: "preset", id: "sky-1" },
    avatar_url: null,
    briefing_time: "07:30",
    evening_briefing_time: "21:00",
    timezone: "Asia/Shanghai",
    created_at: now,
    updated_at: now,
  },
  onboarding_status: "completed",
  needs_onboarding: false,
  server_time: now,
});

const makeBriefings = (): BriefingListResponse => ({
  briefing_time: "07:30",
  evening_briefing_time: "21:00",
  preference: "早间只看两件大事",
  evening_preference: "晚间重点回顾拾光",
  items: [
    {
      date: "2026-12-20",
      period: "evening",
      title: "晚间简报",
      summary: "今天平稳收尾",
      sections: [
        {
          tag: "今日拾光",
          title: "今天记下了 2 条片段",
          items: [{ title: "买了新豆子" }],
          suggested_prompt: "复盘今天",
        },
      ],
      highlights: ["今天记下了 2 条片段"],
      pending_reminders: [],
      created_at: now,
      updated_at: now,
    },
    {
      date: "2026-12-19",
      period: "evening",
      title: "昨日晚间简报",
      summary: "昨日总结",
      sections: [
        {
          tag: "昨日拾光",
          title: "昨日完成迁移",
          items: [{ title: "整理文档" }],
        },
      ],
      highlights: ["昨日完成迁移"],
      pending_reminders: [],
      created_at: now,
      updated_at: now,
    },
    {
      date: "2026-12-20",
      period: "morning",
      title: "早间简报",
      summary: "早间重点",
      sections: [
        {
          tag: "进行中任务",
          title: "推进双简报设计",
          items: [{ title: "写完接口与页面" }],
          suggested_prompt: "理一下今天顺序",
        },
      ],
      highlights: ["推进双简报设计"],
      pending_reminders: [],
      created_at: now,
      updated_at: now,
    },
  ],
});

const makeDiaries = (): DiaryListResponse => ({
  items: [
    {
      date: "2026-12-20",
      title: "手冲与代码的一天",
      content_md: "今天很有节奏。",
      created_at: now,
      updated_at: now,
    },
  ],
});

const readyModel: ModelConfig = {
  configured: true,
  source: "ui",
  masked_key: "sk-***1234",
  provider: "anthropic",
  base_url: "https://api.anthropic.com",
  model: "claude-sonnet-4-6",
  thinking_level: null,
  daily_token_budget: null,
  availability: "ready",
  tier_models: { fast: "", balanced: "", deep: "" },
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("BriefingPage dual briefings", () => {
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
    vi.restoreAllMocks();
  });

  const renderPage = async ({
    url = "/briefing?period=morning",
    briefings = makeBriefings(),
    diaries = makeDiaries(),
    model = readyModel,
  }: {
    url?: string;
    briefings?: BriefingListResponse;
    diaries?: DiaryListResponse;
    model?: ModelConfig;
  } = {}) => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
        calls.push({ path, method, body });

        if (path === "/api/bootstrap") return jsonResponse(makeBootstrap());
        if (path === "/api/briefings") return jsonResponse(briefings);
        if (path === "/api/settings/model") return jsonResponse(model);
        if (path === "/api/diaries") return jsonResponse(diaries);
        if (path === "/api/settings/general" && method === "PUT") {
          return jsonResponse({
            owner_display_name: "小明",
            bot_name: "拾光",
            avatar: { kind: "preset", id: "sky-1" },
            avatar_url: null,
            briefing_time: "07:30",
            evening_briefing_time: "21:45",
            timezone: "Asia/Shanghai",
            font_scale: "normal",
            notifications: {
              enabled: false,
              categories: { approval: true, briefing: true, proactive: true },
            },
          });
        }
        if (path === "/api/briefings/preference" && method === "PUT") {
          return jsonResponse(body);
        }
        return jsonResponse({}, 404);
      }),
    );

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[url]}>
            <ToastProvider>
              <Routes>
                <Route path="/briefing" element={<BriefingPage />} />
                <Route path="/diaries/:date" element={<div>日记详情页</div>} />
                <Route path="/settings" element={<div>模型设置页</div>} />
              </Routes>
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    return calls;
  };

  it("deep links to the requested date and period from notification URL", async () => {
    await renderPage({ url: "/briefing?date=2026-12-19&period=evening" });
    await vi.waitFor(() => expect(container.textContent).toContain("昨日完成迁移"));
    expect(container.querySelector("h1")?.textContent).toBe("晚间简报");
    expect(container.textContent).not.toContain("今天记下了 2 条片段");
  });

  it("switches between morning and evening briefings without rendering diary section", async () => {
    const calls = await renderPage({ url: "/briefing?period=morning" });
    await vi.waitFor(() => expect(container.textContent).toContain("推进双简报设计"));
    expect(container.querySelector("h1")?.textContent).toBe("早间简报");
    expect(container.textContent).toContain("07:30");

    const eveningTab = [...container.querySelectorAll<HTMLElement>('[role="radio"],button')].find(
      (el) => el.textContent?.trim() === "晚间",
    )!;
    await act(async () => eveningTab.click());

    await vi.waitFor(() => expect(container.textContent).toContain("今天记下了 2 条片段"));
    expect(container.querySelector("h1")?.textContent).toBe("晚间简报");
    expect(container.textContent).not.toContain("手冲与代码的一天");
    expect(container.textContent).not.toContain("今日日记");
    expect(container.textContent).not.toContain("当日日记");
    expect(container.querySelector('a[href^="/diaries/"]')).toBeNull();
    expect(calls.some((c) => c.path === "/api/diaries")).toBe(false);
  });

  it("saves period-specific time and preference via /api/settings/general", async () => {
    const calls = await renderPage({ url: "/briefing?period=evening" });
    await vi.waitFor(() => expect(container.textContent).toContain("晚间简报"));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="内容偏好设置"]')!.click();
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("晚间简报设置"));

    const timeInput = document.querySelector<HTMLInputElement>('[aria-label="晚间推送时间"]')!;
    const prefTextarea = document.querySelector<HTMLTextAreaElement>('[aria-label="内容偏好"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        timeInput,
        "21:45",
      );
      timeInput.dispatchEvent(new Event("input", { bubbles: true }));
      timeInput.dispatchEvent(new Event("change", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        prefTextarea,
        "只总结三点收获",
      );
      prefTextarea.dispatchEvent(new Event("input", { bubbles: true }));
      prefTextarea.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const saveBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "保存",
    )!;
    await act(async () => saveBtn.click());

    await vi.waitFor(() =>
      expect(calls.some((c) => c.path === "/api/briefings/preference" && c.method === "PUT")).toBe(
        true,
      ),
    );
    expect(
      calls.find((c) => c.path === "/api/settings/general" && c.method === "PUT")?.body,
    ).toEqual({ evening_briefing_time: "21:45" });
  });

  it("shows model recovery link when empty and model is unavailable without adding generate buttons", async () => {
    await renderPage({
      url: "/briefing?period=evening",
      briefings: { ...makeBriefings(), items: [] },
      diaries: { items: [] },
      model: {
        ...readyModel,
        configured: false,
        source: "none",
        masked_key: null,
        availability: "unconfigured",
        reason: "not_configured",
      },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("还没有晚间简报"));
    expect(container.textContent).toContain("未配置密钥");
    const recoveryLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/settings?section=model"]',
    );
    expect(recoveryLink).toBeTruthy();
    expect(container.querySelector('[aria-label="生成晚间简报"]')).toBeNull();
    expect(container.textContent).not.toContain("生成晚间简报");
  });

  it("omits manual generate-briefing buttons in populated and empty states", async () => {
    await renderPage({ url: "/briefing?period=morning" });
    await vi.waitFor(() => expect(container.textContent).toContain("推进双简报设计"));
    expect(container.querySelector('[aria-label="生成早间简报"]')).toBeNull();
    expect(container.querySelector('[aria-label="生成晚间简报"]')).toBeNull();
    expect(container.textContent).not.toContain("生成早间简报");
    expect(container.textContent).not.toContain("生成晚间简报");

    await act(async () => root.unmount());
    root = createRoot(container);
    queryClient.clear();

    await renderPage({
      url: "/briefing?period=evening",
      briefings: { ...makeBriefings(), items: [] },
      diaries: { items: [] },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("还没有晚间简报"));
    expect(container.querySelector('[aria-label="生成晚间简报"]')).toBeNull();
    expect(container.textContent).not.toContain("生成晚间简报");
    expect(container.textContent).not.toContain("生成当日日记");
    expect(container.textContent).not.toContain("生成今日日记");
  });
});
