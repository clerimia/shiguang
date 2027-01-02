import { artifactsApi } from "@/features/artifacts";
import type { OutboxMessage } from "@shiguang/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageView } from "./MessageView";
import { ToastProvider } from "@/components/toast";

import { artifactRefsFromHandoff, type PendingHandoffItem } from "./handoff";

const now = "2026-12-24T06:00:00.000Z";
const message = (part: OutboxMessage["parts"][number]): OutboxMessage => ({
  id: "msg_1",
  target_channel: "chat",
  channel: "web",
  parts: [part],
  lineage: {
    turn_id: "turn_1",
    trigger_type: "user_message",
    trigger_source: "chat",
    origin_message_id: null,
    source_channel: "web",
    is_final: true,
  },
  notified: true,
  dispatch_status: "sent",
  created_at: now,
});

describe("chat artifact references", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
    vi.restoreAllMocks();
  });

  it("pins output cards and source links to the referenced revision", async () => {
    vi.spyOn(artifactsApi, "artifactVersion").mockResolvedValue({
      id: "rev_2",
      artifact_id: "doc1",
      version: 2,
      title: "旧版报告",
      type: "document",
      mime_type: "text/plain",
      language: null,
      summary: "",
      base_version: 1,
      content_text: "v2",
      r2_key: null,
      download_url: null,
      size_bytes: 2,
      sha256: null,
      change_note: "",
      task_id: null,
      run_id: null,

      source_machine_id: null,
      source_machine_path: null,
      created_at: now,
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ToastProvider>
              <MessageView
                message={message({
                  type: "artifact",
                  artifact_id: "doc1",
                  title: "旧版报告",
                  artifact_type: "document",
                  version: 2,
                })}
              />
            </ToastProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(link.getAttribute("href")).toBe("/artifacts/doc1?v=2");
    const preview = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("预览"),
    )!;
    await act(async () => preview.click());
    await vi.waitFor(() => expect(artifactsApi.artifactVersion).toHaveBeenCalledWith("doc1", 2));
  });

  it("exposes a model repair entry from an unavailable-model message", async () => {
    await act(async () => {
      root.render(
        <MemoryRouter>
          <ToastProvider>
            <MessageView
              message={message({ type: "text", text: "模型不可用，请核对模型与端点" })}
            />
          </ToastProvider>
        </MemoryRouter>,
      );
    });
    const repair = [...container.querySelectorAll<HTMLAnchorElement>("a")].find((link) =>
      link.textContent?.includes("修复模型"),
    );
    expect(repair?.getAttribute("href")).toBe("/settings?section=model");
  });

  it("keeps source links and handoff payloads pinned to exact revisions", async () => {
    const items: PendingHandoffItem[] = [
      { id: "doc1", kind: "artifact", preview: "v1", version: 1 },
      { id: "doc1", kind: "artifact", preview: "v2", version: 2 },
    ];
    expect(artifactRefsFromHandoff(items)).toEqual([
      { artifact_id: "doc1", version: 1 },
      { artifact_id: "doc1", version: 2 },
    ]);

    await act(async () => {
      root.render(
        <MemoryRouter>
          <ToastProvider>
            <MessageView
              message={message({
                type: "text",
                text: "引用旧版",
                source_artifact_refs: [{ artifact_id: "doc1", version: 1 }],
              })}
            />
          </ToastProvider>
        </MemoryRouter>,
      );
    });
    expect(container.querySelector('a[href="/artifacts/doc1?v=1"]')).toBeTruthy();
  });
});
