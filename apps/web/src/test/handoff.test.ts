import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingHandoff,
  consumeChatDraft,
  emitChatDraft,
  enqueuePendingHandoff,
  mergePendingHandoff,
  planPendingHandoff,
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

describe("planPendingHandoff and enqueuePendingHandoff", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
  });

  it("rejects the 21st distinct item with capacity_full while leaving current untouched", () => {
    const current = Array.from({ length: 20 }, (_, index) => momentItem(`m${index}`));
    const snapshot = [...current];
    const extra = momentItem("m20");

    const result = planPendingHandoff(current, [extra]);

    expect(current).toEqual(snapshot);
    expect(result.next).toEqual(snapshot);
    expect(result.added).toEqual([]);
    expect(result.duplicates).toEqual([]);
    expect(result.rejected).toEqual([extra]);
    expect(result.reason).toBe("capacity_full");
    expect(mergePendingHandoff(current, [extra])).toEqual(result.next);
  });

  it("admits 2 items and rejects 3 items on 18 + 5", () => {
    const current = Array.from({ length: 18 }, (_, index) => momentItem(`m${index}`));
    const incoming = Array.from({ length: 5 }, (_, index) => momentItem(`m${18 + index}`));

    const result = planPendingHandoff(current, incoming);

    expect(result.next).toHaveLength(20);
    expect(result.added).toEqual([momentItem("m18"), momentItem("m19")]);
    expect(result.duplicates).toEqual([]);
    expect(result.rejected).toEqual([momentItem("m20"), momentItem("m21"), momentItem("m22")]);
    expect(result.reason).toBe("capacity_full");
  });

  it("tracks cross-batch and intra-batch duplicates across moment, thread, and pinned artifact versions", () => {
    const current: PendingHandoffItem[] = [
      momentItem("shared"),
      threadItem("th1"),
      artifactItem("doc1", 1),
    ];
    const incoming: PendingHandoffItem[] = [
      { id: "shared", kind: "moment", preview: "dup current" },
      threadItem("th1"),
      artifactItem("doc1", 1),
      artifactItem("doc1", 2),
      artifactItem("doc1", 2),
      threadItem("th2"),
      threadItem("th2"),
      momentItem("fresh"),
      momentItem("fresh"),
    ];

    const result = planPendingHandoff(current, incoming);

    expect(result.next).toEqual([
      momentItem("shared"),
      threadItem("th1"),
      artifactItem("doc1", 1),
      artifactItem("doc1", 2),
      threadItem("th2"),
      momentItem("fresh"),
    ]);
    expect(result.added).toEqual([artifactItem("doc1", 2), threadItem("th2"), momentItem("fresh")]);
    expect(result.duplicates).toEqual([
      { id: "shared", kind: "moment", preview: "dup current" },
      threadItem("th1"),
      artifactItem("doc1", 1),
      artifactItem("doc1", 2),
      threadItem("th2"),
      momentItem("fresh"),
    ]);
    expect(result.rejected).toEqual([]);
    expect(result.reason).toBeNull();
  });

  it("classifies existing items as duplicates rather than rejected when queue is full at 20", () => {
    const current = Array.from({ length: 20 }, (_, index) =>
      index === 0 ? artifactItem("doc1", 1) : momentItem(`m${index}`),
    );

    const dupOnly = planPendingHandoff(current, [artifactItem("doc1", 1)]);
    expect(dupOnly.added).toEqual([]);
    expect(dupOnly.duplicates).toEqual([artifactItem("doc1", 1)]);
    expect(dupOnly.rejected).toEqual([]);
    expect(dupOnly.reason).toBeNull();

    const mixed = planPendingHandoff(current, [
      artifactItem("doc1", 1),
      artifactItem("doc1", 2),
      artifactItem("doc1", 2),
    ]);
    expect(mixed.added).toEqual([]);
    expect(mixed.duplicates).toEqual([artifactItem("doc1", 1), artifactItem("doc1", 2)]);
    expect(mixed.rejected).toEqual([artifactItem("doc1", 2)]);
    expect(mixed.reason).toBe("capacity_full");
  });

  it("keeps status quo of allowing an 11th thread in frontend queue (HD-01 pending)", () => {
    // 现状对照：服务端 chatSendSchema 限制 handoff_thread_ids.max(10)，
    // 但 HD-01 未拍板前前端仍仅按总项上限 MAX_ITEMS = 20 校验。
    const threads = Array.from({ length: 11 }, (_, index) => threadItem(`th${index + 1}`));

    const result = planPendingHandoff([], threads);

    expect(result.next).toHaveLength(11);
    expect(result.added).toHaveLength(11);
    expect(result.rejected).toEqual([]);
    expect(result.reason).toBeNull();
  });

  it("filters invalid artifact revisions and non-artifact items carrying versions", () => {
    const invalidItems = [
      { id: "doc1", kind: "artifact", preview: "missing" },
      { id: "doc1", kind: "artifact", preview: "zero", version: 0 },
      { id: "doc1", kind: "artifact", preview: "float", version: 1.5 },
      { id: "m1", kind: "moment", preview: "bad version", version: 1 },
    ] as unknown as PendingHandoffItem[];

    sessionStorage.setItem("shiguang:pending-handoff", JSON.stringify(invalidItems));
    expect(readPendingHandoff()).toEqual([]);

    const result = planPendingHandoff(
      [artifactItem("doc1", 1)],
      [...invalidItems, artifactItem("doc1", 2)],
    );
    expect(result.next).toEqual([artifactItem("doc1", 1), artifactItem("doc1", 2)]);
    expect(result.added).toEqual([artifactItem("doc1", 2)]);
    expect(result.duplicates).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(result.reason).toBeNull();
  });

  it("writes storage and notifies subscribers only when enqueuePendingHandoff adds items", () => {
    const onHandoff = vi.fn();
    const unsub = subscribePendingHandoff(onHandoff);
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    try {
      expect(enqueuePendingHandoff([]).added).toEqual([]);
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(onHandoff).not.toHaveBeenCalled();

      const first = enqueuePendingHandoff([momentItem("m1")]);
      expect(first.added).toEqual([momentItem("m1")]);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(onHandoff).toHaveBeenCalledTimes(1);

      const dup = enqueuePendingHandoff([momentItem("m1")]);
      expect(dup.added).toEqual([]);
      expect(dup.duplicates).toEqual([momentItem("m1")]);
      expect(dup.reason).toBeNull();
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(onHandoff).toHaveBeenCalledTimes(1);

      writePendingHandoff(Array.from({ length: 20 }, (_, index) => momentItem(`f${index}`)));
      setItemSpy.mockClear();
      onHandoff.mockClear();

      const full = enqueuePendingHandoff([momentItem("overflow")]);
      expect(full.added).toEqual([]);
      expect(full.rejected).toEqual([momentItem("overflow")]);
      expect(full.reason).toBe("capacity_full");
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(onHandoff).not.toHaveBeenCalled();
      expect(readPendingHandoff()).toHaveLength(20);
    } finally {
      unsub();
    }
  });
});
