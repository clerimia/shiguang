import type { OutboxMessage, UserMessage } from "@shiguang/shared";
import { describe, expect, it } from "vitest";
import { buildChatTimeline } from "../lib/chat-timeline";

const makeUser = (id: string, created_at: string, turn_id: string | null): UserMessage => ({
  id,
  session_id: "main",
  channel: "web",
  content: id,
  turn_id,
  created_at,
});

const makeAssistant = (id: string, created_at: string, turn_id: string): OutboxMessage => ({
  id,
  target_channel: "chat",
  channel: "web",
  parts: [{ type: "text", text: id }],
  lineage: {
    turn_id,
    trigger_type: turn_id.startsWith("sys") ? "system" : "user_message",
    trigger_source: "chat",
    origin_message_id: null,
    source_channel: "web",
    is_final: true,
  },
  notified: true,
  dispatch_status: "sent",
  created_at,
});

describe("buildChatTimeline", () => {
  it("interleaves non-turn welcome/proactive messages chronologically with user turns", () => {
    const welcome = makeAssistant("welcome", "2026-12-23T08:00:00.000Z", "sys_welcome");
    const u1 = makeUser("u1", "2026-12-23T08:05:00.000Z", "turn_1");
    const a1 = makeAssistant("a1", "2026-12-23T08:05:02.000Z", "turn_1");
    const proactive = makeAssistant("proactive", "2026-12-23T08:10:00.000Z", "sys_briefing");
    const u2 = makeUser("u2", "2026-12-23T08:15:00.000Z", "turn_2");
    const a2 = makeAssistant("a2", "2026-12-23T08:15:03.000Z", "turn_2");

    const timeline = buildChatTimeline([u2, u1], [a2, welcome, proactive, a1]);
    expect(timeline.map((item) => item.id)).toEqual([
      "welcome",
      "u1",
      "a1",
      "proactive",
      "u2",
      "a2",
    ]);
  });

  it("keeps multi-part replies under their user turn sorted by timestamp", () => {
    const u1 = makeUser("u1", "2026-12-23T08:05:00.000Z", "turn_1");
    const a1First = makeAssistant("a1-first", "2026-12-23T08:05:01.000Z", "turn_1");
    const a1Second = makeAssistant("a1-second", "2026-12-23T08:05:04.000Z", "turn_1");

    const timeline = buildChatTimeline([u1], [a1Second, a1First]);
    expect(timeline.map((item) => item.id)).toEqual(["u1", "a1-first", "a1-second"]);
  });

  it("deduplicates repeated assistant cards while preserving exact artifact references", () => {
    const u1 = makeUser("u1", "2026-12-23T08:05:00.000Z", "turn_1");
    const a1 = {
      ...makeAssistant("a1", "2026-12-23T08:05:01.000Z", "turn_1"),
      parts: [
        {
          type: "text" as const,
          text: "v1",
          source_artifact_refs: [{ artifact_id: "doc1", version: 1 }],
        },
      ],
    };
    expect(buildChatTimeline([u1], [a1, a1])).toHaveLength(2);
    const assistant = buildChatTimeline([u1], [a1])[1];
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind !== "assistant") return;
    expect(
      (assistant.message.parts[0] as { source_artifact_refs: unknown }).source_artifact_refs,
    ).toEqual([{ artifact_id: "doc1", version: 1 }]);
  });
});
