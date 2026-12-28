import type { BrowserHandoffPart, OutboxMessage } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageView } from "../components/MessageView";
import { ToastProvider } from "../components/toast";

const now = "2026-12-28T10:00:00.000Z";
const expiresAt = "2026-12-28T10:30:00.000Z";
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
const sockets: MockView[] = [];

class MockView extends EventTarget {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = MockView.OPEN;
  binaryType = "blob";
  url: string;
  onmessage?: (event: MessageEvent) => void;
  onclose?: () => void;
  onerror?: () => void;
  sent: unknown[] = [];
  constructor(url: string) {
    super();
    this.url = url;
    sockets.push(this);
  }
  receive(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
  send(json: string) {
    this.sent.push(JSON.parse(json));
  }
  close() {
    this.readyState = 2;
  }
  finish() {
    this.readyState = MockView.CLOSED;
    this.onclose?.();
    this.dispatchEvent(new Event("close"));
  }
}

const makeMessage = (overrides: Partial<BrowserHandoffPart> = {}): OutboxMessage => ({
  id: "msg_bh_1",
  target_channel: "chat:web",
  channel: "web",
  parts: [
    {
      type: "browser_handoff",
      handoff_id: "bh_1",
      node_id: "node_studio",
      node_name: "studio",
      space_id: 2,
      task_id: "task_1",
      run_id: "run_1",
      can_view: true,
      can_release: true,
      status: "waiting",
      expires_at: expiresAt,
      ...overrides,
    },
  ],
  lineage: {
    turn_id: "turn_1",
    trigger_type: "user_message",
    trigger_source: "task",
    origin_message_id: null,
    source_channel: "web",
    is_final: false,
  },
  notified: true,
  dispatch_status: "sent",
  created_at: now,
});

const findButton = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === text,
  );

const click = async (text: string) => {
  const btn = findButton(text);
  expect(btn, `button "${text}"`).toBeTruthy();
  await act(async () => btn!.click());
};

const sendFrame = async (socket: MockView) => {
  const img = document.querySelector("img")!;
  await act(async () => {
    socket.receive(jpeg);
    img.dispatchEvent(new Event("load"));
  });
  return img;
};

describe("BrowserHandoffView in MessageView (#41)", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;
  const fetchMock = vi.fn<typeof fetch>();

  const renderMessage = async (overrides: Partial<BrowserHandoffPart> = {}) => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <MessageView message={makeMessage(overrides)} />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
  };

  beforeEach(() => {
    let frameCounter = 0;
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    vi.stubGlobal("WebSocket", MockView);
    vi.stubGlobal(
      "fetch",
      fetchMock.mockReset().mockResolvedValue(
        new Response(JSON.stringify({ released: true, resumed_handoff_ids: ["bh_1"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = () => `blob:handoff-${++frameCounter}`;
        static override revokeObjectURL = vi.fn();
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      for (const s of sockets.splice(0)) {
        if (s.readyState !== MockView.CLOSED) s.finish();
      }
    });
    notifyManager.setNotifyFunction((fn) => fn());
    queryClient.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("opens read-only browser tab view inline, switches to control, never releases on close, and releases explicitly once", async () => {
    await renderMessage();
    expect(container.textContent).toContain("studio");
    expect(container.textContent).toContain("等待接管");
    // No slogans/subtitles or nested border cards.
    expect(container.textContent).not.toMatch(/设置 → 能力|桌面接管|请先/);
    expect(container.querySelectorAll("div.border, section.border, article.border")).toHaveLength(
      0,
    );

    // Open view directly from card in observe mode (browser tab only, space=2).
    await click("观察");
    expect(sockets).toHaveLength(1);
    const observe = sockets[0]!;
    expect(observe.url).toBe(
      `ws://${location.host}/api/settings/capabilities/machines/node_studio/view?kind=browser&mode=observe&space=2`,
    );
    const obsImg = await sendFrame(observe);
    expect(document.querySelector('[aria-label="输入文本"]')).toBeNull();
    obsImg.click();
    obsImg.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(observe.sent).toEqual([]);

    // Closing view does NOT release control.
    await click("关闭画面");
    expect(observe.readyState).toBe(2);
    await act(async () => observe.finish());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).toContain("等待接管");

    // Re-entering opens a fresh WS (re-authenticating) and allows takeover.
    await click("观察");
    expect(sockets).toHaveLength(2);
    const observe2 = sockets[1]!;
    await sendFrame(observe2);
    await click("接管");
    await act(async () => observe2.finish());
    expect(sockets).toHaveLength(3);
    const control = sockets[2]!;
    expect(control.url).toBe(
      `ws://${location.host}/api/settings/capabilities/machines/node_studio/view?kind=browser&mode=control&space=2`,
    );
    await sendFrame(control);
    expect(document.querySelector('[aria-label="输入文本"]')).not.toBeNull();

    // Explicit release closes socket FIRST, then posts release with handoff_id.
    await click("交还控制权");
    expect(control.readyState).toBe(2);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/settings/capabilities/machines/node_studio/release",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        cache: "no-store",
        body: JSON.stringify({ handoff_id: "bh_1" }),
      }),
    );
  });

  it("hides view entry when can_view is false and renders direct release button", async () => {
    await renderMessage({ can_view: false, can_release: true });
    expect(findButton("观察")).toBeUndefined();
    await click("交还控制权");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it("renders terminal states as dot + short label with no active buttons", async () => {
    for (const [status, label] of [
      ["released", "已交还"],
      ["cancelled", "已取消"],
      ["expired", "已过期"],
    ] as const) {
      await renderMessage({ status });
      expect(container.textContent).toContain(label);
      expect(findButton("观察")).toBeUndefined();
      expect(findButton("交还控制权")).toBeUndefined();
    }
  });

  it("ignores duplicate release clicks while pending and uses overflow-safe layout classes for 1440/960/375 viewports", async () => {
    let resolveFetch!: (res: Response) => void;
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    await renderMessage();

    // Responsive/overflow safety checks across desktop (1440), single-col (960), and mobile (375).
    const card = container.firstElementChild?.firstElementChild as HTMLElement | null;
    expect(card?.className).toContain("min-w-0");
    expect(card?.innerHTML).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    for (const width of [1440, 960, 375]) {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      window.dispatchEvent(new Event("resize"));
      expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
    }

    const releaseBtn = findButton("交还控制权")!;
    await act(async () => {
      releaseBtn.click();
      releaseBtn.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFetch(
        new Response(JSON.stringify({ released: true, resumed_handoff_ids: ["bh_1"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
  });
});
