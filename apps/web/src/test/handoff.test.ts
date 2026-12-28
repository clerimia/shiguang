import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingHandoff,
  consumeChatDraft,
  emitChatDraft,
  mergePendingHandoff,
  readPendingHandoff,
  subscribeChatDraft,
  subscribePendingHandoff,
  writePendingHandoff,
  type PendingHandoffItem,
} from "../lib/handoff";

const momentItem = (id: string): PendingHandoffItem => ({
  id,
  kind: "moment",
  preview: `stream ${id}`,
});

const artifactItem = (id: string, version = 1): PendingHandoffItem => ({
  id,
  kind: "artifact",
  preview: `artifact ${id}`,
  version,
});

const threadItem = (id: string): PendingHandoffItem => ({
  id,
  kind: "thread",
  preview: `thread ${id}`,
});

describe("pending handoff", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("stores and reads moment, thread, and artifact items", () => {
    writePendingHandoff([momentItem("a"), threadItem("th1"), artifactItem("doc1", 2)]);
    expect(readPendingHandoff()).toEqual([
      momentItem("a"),
      threadItem("th1"),
      artifactItem("doc1", 2),
    ]);
    clearPendingHandoff();
    expect(readPendingHandoff()).toEqual([]);
  });

  it("deduplicates artifact drafts by artifact id and revision", () => {
    const merged = mergePendingHandoff(
      [momentItem("shared"), artifactItem("doc1", 1)],
      [
        { id: "shared", kind: "moment", preview: "dup" },
        threadItem("shared"),
        artifactItem("shared", 3),
        artifactItem("doc1", 2),
        momentItem("b"),
      ],
    );
    expect(merged).toEqual([
      momentItem("shared"),
      artifactItem("doc1", 1),
      threadItem("shared"),
      artifactItem("shared", 3),
      artifactItem("doc1", 2),
      momentItem("b"),
    ]);
  });

  it("does not read an artifact draft without an exact revision", () => {
    sessionStorage.setItem(
      "shiguang:pending-handoff",
      JSON.stringify([{ id: "doc1", kind: "artifact", preview: "old" }]),
    );
    expect(readPendingHandoff()).toEqual([]);
  });

  it("caps the queue at 20 items", () => {
    const merged = mergePendingHandoff(
      [],
      Array.from({ length: 25 }, (_, index) => momentItem(String(index))),
    );
    expect(merged).toHaveLength(20);
  });

  it("ignores malformed storage values", () => {
    sessionStorage.setItem("shiguang:pending-handoff", "not-json");
    expect(readPendingHandoff()).toEqual([]);
    sessionStorage.setItem("shiguang:pending-handoff", JSON.stringify([{ id: 1 }]));
    expect(readPendingHandoff()).toEqual([]);
  });

  it("notifies handoff and draft subscribers", () => {
    const onHandoff = vi.fn();
    const onDraft = vi.fn();
    const unsubHandoff = subscribePendingHandoff(onHandoff);
    const unsubDraft = subscribeChatDraft(onDraft);

    writePendingHandoff([artifactItem("x", 4)]);
    clearPendingHandoff();
    emitChatDraft("整理一下今天的安排");

    expect(onHandoff).toHaveBeenCalledTimes(2);
    expect(onDraft).toHaveBeenCalledWith("整理一下今天的安排");
    expect(consumeChatDraft()).toBe("整理一下今天的安排");
    expect(consumeChatDraft()).toBeNull();

    unsubHandoff();
    unsubDraft();
  });
});
