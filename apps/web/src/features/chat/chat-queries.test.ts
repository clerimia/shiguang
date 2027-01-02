import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/query-keys";
import {
  buildChatSendPayload,
  buildOptimisticChatMessage,
  invalidateChatAfterSend,
} from "./chat-queries";
import { matchesMessageQuery } from "./chat-search";
import type { TimelineItem } from "./chat-timeline";

describe("chat-queries helpers", () => {
  it("omits empty fields and pins channel to web in send payload", () => {
    const payload = buildChatSendPayload({
      content: "",
      tempId: "temp_1",
      momentIds: ["m1"],
      threadIds: [],
      artifactRefs: [{ artifact_id: "a1", version: 2 }],
    });
    expect(payload).toMatchObject({
      handoff_moment_ids: ["m1"],
      artifact_refs: [{ artifact_id: "a1", version: 2 }],
      channel: "web",
    });
    expect("text" in payload).toBe(false);
    expect("handoff_thread_ids" in payload).toBe(false);
    expect(payload.client_event_id).toBeTruthy();
  });

  it("builds optimistic fallback display text by reference priority", () => {
    expect(
      buildOptimisticChatMessage({
        content: "你好",
        tempId: "t1",
        momentIds: ["m1"],
        threadIds: ["th1"],
        artifactRefs: [{ artifact_id: "a1", version: 1 }],
      }).content,
    ).toBe("你好");
    expect(
      buildOptimisticChatMessage({
        content: "",
        tempId: "t2",
        momentIds: ["m1"],
        threadIds: ["th1"],
        artifactRefs: [{ artifact_id: "a1", version: 1 }],
      }).content,
    ).toBe("想和你聊聊这 1 份交付。");
    expect(
      buildOptimisticChatMessage({
        content: "",
        tempId: "t3",
        momentIds: ["m1"],
        threadIds: ["th1", "th2"],
        artifactRefs: [],
      }).content,
    ).toBe("想和你聊聊这 2 条线索。");
    expect(
      buildOptimisticChatMessage({
        content: "",
        tempId: "t4",
        momentIds: ["m1", "m2", "m3"],
        threadIds: [],
        artifactRefs: [],
      }).content,
    ).toBe("想和你聊聊这 3 条记录。");
  });

  it("invalidates chat and stream queries after send", async () => {
    const queryClient = new QueryClient();
    const spy = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue();

    await invalidateChatAfterSend(queryClient);

    expect(spy).toHaveBeenNthCalledWith(1, { queryKey: queryKeys.chat });
    expect(spy).toHaveBeenNthCalledWith(2, { queryKey: queryKeys.stream });
  });
});

describe("matchesMessageQuery", () => {
  it("matches user content and assistant part fields", () => {
    const userItem: TimelineItem = {
      kind: "user",
      id: "u1",
      created_at: "2026-12-23T08:00:00.000Z",
      message: {
        id: "u1",
        session_id: "main",
        channel: "web",
        content: "整理周报",
        turn_id: null,
        created_at: "2026-12-23T08:00:00.000Z",
      },
    };
    expect(matchesMessageQuery(userItem, "周报")).toBe(true);
    expect(matchesMessageQuery(userItem, "月报")).toBe(false);
  });
});
