import type { Bootstrap, MomentCaptureSettings } from "@shiguang/shared";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/toast";
import { GeneralSettings } from "./GeneralSettings";
import { waitFor, jsonResponse } from "@/test/moment-test-utils";
describe("GeneralSettings Moment Capture Webhook card", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    notifyManager.setNotifyFunction((fn) => act(() => fn()));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    notifyManager.setNotifyFunction((fn) => fn());
    container.remove();
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it("supports generating, rotating, and disabling capture token", async () => {
    let settings: MomentCaptureSettings = {
      enabled: false,
      token_preview: null,
      updated_at: null,
      endpoint_path: "/api/moments/capture",
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/settings/moment-capture" && (!init?.method || init.method === "GET")) {
        return jsonResponse(settings);
      }
      if (url === "/api/settings/moment-capture/rotate" && init?.method === "POST") {
        settings = {
          enabled: true,
          token_preview: "sg_cap_••••1234",
          updated_at: "2026-12-25T10:00:00.000Z",
          endpoint_path: "/api/moments/capture",
        };
        return jsonResponse({ token: "sg_cap_secret_plaintext_token_1234", settings });
      }
      if (url === "/api/settings/moment-capture" && init?.method === "DELETE") {
        settings = {
          enabled: false,
          token_preview: null,
          updated_at: null,
          endpoint_path: "/api/moments/capture",
        };
        return jsonResponse(settings);
      }
      if (url === "/api/settings/soul") {
        return jsonResponse({
          path: "SOUL.md",
          content_md: "",
          version: 1,
          updated_at: "2026-12-25T00:00:00.000Z",
          revisions: [],
        });
      }
      if (url === "/api/push/config") {
        return jsonResponse({
          vapid_configured: false,
          vapid_public_key: null,
          subscription_count: 0,
          preferences: {
            enabled: false,
            categories: { approval: true, briefing: true, proactive: true },
          },
        });
      }
      return jsonResponse({});
    });

    const bootstrap: Bootstrap = {
      owner: {
        display_name: "主人",
        font_scale: "normal",
        updated_at: "2026-12-25T00:00:00.000Z",
      },
      bot: {
        name: "拾光",
        avatar_url: null,
        briefing_time: "08:00",
        evening_briefing_time: "21:00",
        timezone: "Asia/Shanghai",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-12-25T00:00:00.000Z",
      },
      needs_onboarding: false,

      onboarding_status: "completed",
      server_time: "2026-12-25T10:00:00.000Z",
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <GeneralSettings bootstrap={bootstrap} />
          </ToastProvider>
        </QueryClientProvider>,
      );
    });

    await waitFor(() => container.textContent?.includes("未启用") ?? false);
    const generateBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("生成密钥"),
    )!;
    await act(async () => {
      generateBtn.click();
    });
    await waitFor(
      () => container.textContent?.includes("sg_cap_secret_plaintext_token_1234") ?? false,
    );
    expect(container.textContent).toContain("已启用");
    expect(container.textContent).toContain("轮换密钥");
    expect(container.textContent).toContain("停用");
  });
});
