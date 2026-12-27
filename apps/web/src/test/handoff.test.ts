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
  preview: `artifact ${id} v${version}`,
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

  it("dedupes artifacts by id and version so v1 and v2 can both be quoted", () => {
    const merged = mergePendingHandoff(
      [momentItem("shared"), artifactItem("doc1", 1)],
      [
        { id: "shared", kind: "moment", preview: "dup" },
        threadItem("shared"),
        artifactItem("doc1", 1),
        artifactItem("doc1", 2),
        artifactItem("shared", 3),
        momentItem("b"),
      ],
    );
    expect(merged).toEqual([
      momentItem("shared"),
      artifactItem("doc1", 1),
      threadItem("shared"),
      artifactItem("doc1", 2),
      artifactItem("shared", 3),
      momentItem("b"),
    ]);
  });

  it("caps the queue at 20 items", () => {
    const merged = mergePendingHandoff(
      [],
      Array.from({ length: 25 }, (_, index) => momentItem(String(index))),
    );
    expect(merged).toHaveLength(20);
  });

  it("ignores malformed storage values and invalid artifact versions", () => {
    sessionStorage.setItem("shiguang:pending-handoff", "not-json");
    expect(readPendingHandoff()).toEqual([]);
    sessionStorage.setItem(
      "shiguang:pending-handoff",
      JSON.stringify([
        { id: 1 },
        { id: "bad0", kind: "artifact", preview: "bad", version: 0 },
        { id: "badneg", kind: "artifact", preview: "bad", version: -1 },
        { id: "badfloat", kind: "artifact", preview: "bad", version: 1.5 },
        artifactItem("ok", 2),
      ]),
    );
    expect(readPendingHandoff()).toEqual([artifactItem("ok", 2)]);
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
