import type { MachineNode } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createAgent } from "@ui-sdk/react/agent";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MachinesCard } from "../pages/settings/MachinesCard";

const agent = createAgent();
const node: MachineNode = {
  id: "node/a",
  name: "studio",
  status: "online",
  enabled: true,
  role: "primary",
  trust_mode: "autonomous",
  has_token: true,
  masked_token: null,
  workspace_root: "/workspace",
  hostname: null,
  platform: "linux",
  node_version: null,
  uptime_sec: null,
  disk_free_mb: null,
  last_heartbeat_at: null,
  created_at: "2026-12-23T06:00:00.000Z",
  updated_at: "2026-12-23T06:00:00.000Z",
};
const path = "/api/settings/capabilities/machines/node%2Fa";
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

const click = async (name: string) => {
  const button = [...document.querySelectorAll<HTMLElement>('button, [role="radio"]')].find(
    (el) => el.getAttribute("aria-label") === name || el.textContent?.trim() === name,
  );
  expect(button, name).toBeTruthy();
  await act(async () => button!.click());
};
const frame = async (socket: MockView) => {
  const img = document.querySelector("img")!;
  await act(async () => {
    socket.receive(jpeg);
    img.dispatchEvent(new Event("load"));
  });
  return img;
};

describe("Machine view", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let client: QueryClient;
  const revoke = vi.fn();
  const request = vi.fn(async () => new Response(JSON.stringify({ released: true })));
  const render = async (capabilities: string[], status: MachineNode["status"] = "online") => {
    await act(async () =>
      root.render(
        <StrictMode>
          <QueryClientProvider client={client}>
            <MachinesCard nodes={[{ ...node, status, capabilities }]} />
          </QueryClientProvider>
        </StrictMode>,
      ),
    );
  };
  beforeEach(() => {
    let counter = 0;
    vi.stubGlobal("WebSocket", MockView);
    vi.stubGlobal("fetch", request.mockClear());
    vi.stubGlobal(
      "URL",
      class extends URL {
        static override createObjectURL = (blob: Blob | MediaSource) => {
          expect(blob).toHaveProperty("type", "image/jpeg");
          return `blob:frame-${++counter}`;
        };
        static override revokeObjectURL = revoke.mockClear();
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient();
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
      for (const socket of sockets.splice(0))
        if (socket.readyState !== MockView.CLOSED) socket.finish();
    });
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  it("keeps a view without release capability read-only and tears it down on offline", async () => {
    await render(["browser.view"]);
    await click("管理 studio");
    expect(document.body.textContent).not.toMatch(/浏览器操作|远程桌面|交还控制权/);
    await click("浏览器画面");
    const socket = sockets[0]!;
    expect(socket.url).toBe(`ws://${location.host}${path}/view?kind=browser&mode=observe&space=1`);
    expect(socket.binaryType).toBe("arraybuffer");
    socket.receive("data:image/jpeg;base64,x");
    socket.receive(new ArrayBuffer(5));
    socket.receive(new ArrayBuffer(4 * 1024 * 1024 + 1));
    expect(document.querySelector("img")?.hasAttribute("src")).toBe(false);
    await frame(socket);
    expect(document.body.textContent).not.toContain("接管");
    await render(["browser.view"], "offline");
    expect(socket.readyState).toBe(2);
    expect(document.querySelector("img")).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:frame-1");
    await render(["browser.view"]);
    await act(async () => socket.finish());
    expect(sockets).toHaveLength(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("waits for the old socket, sends only allowed inputs in control mode, and explicitly releases", async () => {
    await render(["browser.view", "desktop.open", "view.release"]);
    await click("管理 studio");
    const controls = agent
      .snapshot()
      .filter(
        (entry) => !entry.offPage && entry.component !== "more" && entry.component !== "closed",
      );
    for (const entry of controls) expect(entry.label, entry.component).toBeTruthy();
    expect(controls.map((entry) => entry.label)).toEqual(
      expect.arrayContaining(["浏览器空间", "浏览器画面", "远程桌面", "交还控制权"]),
    );
    await click("临时");
    expect(agent.snapshot().find((entry) => entry.label === "浏览器空间")).toMatchObject({
      value: "2",
    });
    await click("浏览器画面");
    expect(sockets).toHaveLength(1);
    const observe = sockets[0]!;
    expect(observe.url).toBe(`ws://${location.host}${path}/view?kind=browser&mode=observe&space=2`);
    const image = await frame(observe);
    expect(document.body.textContent).toContain("观察中");
    expect(document.querySelector('[aria-label="输入文本"]')).toBeNull();
    image.click();
    image.dispatchEvent(new WheelEvent("wheel", { deltaY: 12 }));
    image.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(observe.sent).toEqual([]);
    await frame(observe);
    expect(revoke).toHaveBeenCalledWith("blob:frame-1");
    await click("接管");
    expect(observe.readyState).toBe(2);
    expect(sockets).toHaveLength(1);
    expect(revoke).toHaveBeenCalledWith("blob:frame-2");
    await act(async () => observe.finish());
    expect(sockets).toHaveLength(2);
    const control = sockets[1]!;
    expect(control.url).toBe(`ws://${location.host}${path}/view?kind=browser&mode=control&space=2`);
    const screen = await frame(control);
    expect(document.body.textContent).toContain("已接管");
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 200, 100));
    screen.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 60, clientY: 95 }));
    screen.dispatchEvent(new WheelEvent("wheel", { deltaY: 2345 }));
    screen.dispatchEvent(new WheelEvent("wheel", { deltaY: -1234 }));
    screen.dispatchEvent(new KeyboardEvent("keydown", { key: "F5", bubbles: true }));
    screen.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const input = document.querySelector<HTMLInputElement>('[aria-label="输入文本"]')!;
    expect(input.maxLength).toBe(512);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "拾光",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("发送文本");
    expect(input.value).toBe("");
    const keys = [
      "Backspace",
      "Tab",
      "Enter",
      "Escape",
      "Delete",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
    ];
    for (const key of keys) await click(key);
    expect(control.sent).toEqual([
      { type: "click", x: 0.25, y: 0.75 },
      { type: "scroll", delta: 1000 },
      { type: "scroll", delta: -1000 },
      { type: "key", key: "Enter" },
      { type: "text", text: "拾光" },
      ...keys.map((key) => ({ type: "key", key })),
    ]);
    expect(request).not.toHaveBeenCalled();
    await click("交还控制权");
    expect(control.readyState).toBe(2);
    expect(revoke).toHaveBeenCalledWith("blob:frame-3");
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `${path}/release`,
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        cache: "no-store",
        body: "{}",
      }),
    );
  });

  it("leaves physical Tab and Escape to the dialog while forwarding other control keys", async () => {
    await render(["browser.view", "view.release"]);
    await click("管理 studio");
    await click("浏览器画面");
    await frame(sockets[0]!);
    await click("接管");
    await act(async () => sockets[0]!.finish());
    const control = sockets[1]!;
    const screen = await frame(control);
    screen.focus();
    const press = (key: string, shiftKey = false) =>
      screen.dispatchEvent(
        new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
      );
    expect(press("ArrowDown")).toBe(false);
    expect(press("Tab")).toBe(true);
    expect(press("Tab", true)).toBe(true);
    await act(async () => {
      press("Escape");
    });
    expect(control.sent).toEqual([{ type: "key", key: "ArrowDown" }]);
    expect(document.querySelector("img")).toBeNull();
    expect(control.readyState).toBe(2);
    expect(request).not.toHaveBeenCalled();
  });

  it("always uses space 1 for desktop and never releases on close or disconnect", async () => {
    await render(["desktop.open", "view.release"]);
    await click("管理 studio");
    expect(document.body.textContent).not.toContain("浏览器");
    await click("远程桌面");
    const observe = sockets[0]!;
    expect(observe.url).toBe(`ws://${location.host}${path}/view?kind=desktop&mode=observe&space=1`);
    await frame(observe);
    await click("接管");
    await act(async () => observe.finish());
    const control = sockets[1]!;
    expect(control.url).toContain("kind=desktop&mode=control&space=1");
    await frame(control);
    await click("关闭画面");
    expect(control.readyState).toBe(2);
    await act(async () => control.finish());
    await click("远程桌面");
    const reopened = sockets[2]!;
    expect(reopened.url).toBe(observe.url);
    await frame(reopened);
    await act(async () => reopened.finish());
    expect(document.body.textContent).toContain("画面已断开");
    expect(document.querySelector("img")?.hasAttribute("src")).toBe(false);
    await click("关闭画面");
    expect(request).not.toHaveBeenCalled();
    await click("交还控制权");
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `${path}/release`,
      expect.objectContaining({ method: "POST", body: "{}" }),
    );
  });
});
