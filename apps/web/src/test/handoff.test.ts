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

const streamItem = (id: string): PendingHandoffItem => ({
  id,
  kind: "stream",
  preview: `stream ${id}`,
});

const artifactItem = (id: string, version = 1): PendingHandoffItem => ({
  id,
  kind: "artifact",
  preview: `artifact ${id}`,
  version,
});

const streamThreadItem = (id: string): PendingHandoffItem => ({
  id,
  kind: "stream_thread",
  preview: `thread ${id}`,
});

describe("pending handoff", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("stores and reads stream, stream_thread, and artifact items", () => {
    writePendingHandoff([streamItem("a"), streamThreadItem("th1"), artifactItem("doc1", 2)]);
    expect(readPendingHandoff()).toEqual([
      streamItem("a"),
      streamThreadItem("th1"),
      artifactItem("doc1", 2),
    ]);
    clearPendingHandoff();
    expect(readPendingHandoff()).toEqual([]);
  });

  it("merges without duplicates across same kind+id while keeping distinct kinds", () => {
    const merged = mergePendingHandoff(
      [streamItem("shared"), artifactItem("doc1", 1)],
      [
        { id: "shared", kind: "stream", preview: "dup" },
        streamThreadItem("shared"),
        artifactItem("shared", 3),
        streamItem("b"),
      ],
    );
    expect(merged).toEqual([
      streamItem("shared"),
      artifactItem("doc1", 1),
      streamThreadItem("shared"),
      artifactItem("shared", 3),
      streamItem("b"),
    ]);
  });

  it("caps the queue at 20 items", () => {
    const merged = mergePendingHandoff(
      [],
      Array.from({ length: 25 }, (_, index) => streamItem(String(index))),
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
