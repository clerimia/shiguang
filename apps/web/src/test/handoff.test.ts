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

const item = (id: string): PendingHandoffItem => ({ id, preview: `preview ${id}` });

describe("pending handoff", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("stores and reads pending items", () => {
    writePendingHandoff([item("a"), item("b")]);
    expect(readPendingHandoff()).toEqual([item("a"), item("b")]);
    clearPendingHandoff();
    expect(readPendingHandoff()).toEqual([]);
  });

  it("merges without duplicates and keeps the first preview", () => {
    const merged = mergePendingHandoff(
      [item("a"), item("b")],
      [{ id: "b", preview: "new preview" }, item("c")],
    );
    expect(merged).toEqual([item("a"), item("b"), item("c")]);
  });

  it("caps the queue at 20 items", () => {
    const merged = mergePendingHandoff(
      [],
      Array.from({ length: 25 }, (_, index) => item(String(index))),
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

    writePendingHandoff([item("x")]);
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
