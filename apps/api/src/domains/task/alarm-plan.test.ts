import { describe, expect, it, vi } from "vitest";
import type { SqliteDatabase } from "../../durable/sqlite";
import { TaskScheduler } from "../../durable/task-scheduler";
import { UserHub } from "../../durable/user-hub";
import { earliestAlarmAt, planAlarm } from "./index";

const idle = {
  now: 70_000,
  isActive: false,
  wakeAt: undefined,
  schedulerAt: null,
  approvalExpiryAt: null,
  momentGcAt: null,
  outboundRetryAt: null,
  browserHandoffExpiryAt: null,
  artifactGcAt: null,
  clockOffsetMs: 50_000,
  wallNow: 20_000,
};

describe("alarm planning", () => {
  it("ignores absent and non-positive times before taking the minimum", () => {
    expect(earliestAlarmAt(undefined, null, 0, -1)).toBeNull();
    expect(earliestAlarmAt(50, 0, null, 1, -1, undefined)).toBe(1);
    expect(planAlarm({ ...idle, wakeAt: 0, schedulerAt: -10 })).toBeNull();
    expect(planAlarm({ ...idle, wakeAt: 0, schedulerAt: 90_000, artifactGcAt: 80_000 })).toBe(
      30_000,
    );
  });

  it("uses logical time for the heartbeat and shifts the winner to wall time once", () => {
    expect(planAlarm(idle)).toBeNull();
    expect(planAlarm({ ...idle, isActive: true })).toBe(80_000);
    expect(planAlarm({ ...idle, isActive: true, wakeAt: 75_000 })).toBe(25_000);
    expect(planAlarm({ ...idle, now: 10_000, clockOffsetMs: -10_000, wakeAt: 12_000 })).toBe(
      22_000,
    );
  });

  it.each([1, 70_000, 70_999, 71_000, 71_001])("clamps %i against wallNow + 1s", (wakeAt) => {
    expect(planAlarm({ ...idle, wakeAt })).toBe(wakeAt > 71_000 ? 21_001 : 21_000);
  });
});

// 只替换时钟、存储与查询结果，经过实际的 syncAlarm 队列和 TaskScheduler 合并逻辑。
const alarmFixture = (source?: string) => {
  const now = Date.now();
  const at = now + 60_000;
  const storage = { setAlarm: vi.fn(), deleteAlarm: vi.fn() };
  const get = vi.fn(async (sql: string) => {
    if (sql.includes("FROM task_triggers")) return { next: source === "trigger" ? at : 0 };
    if (sql.includes("FROM approvals")) return { next: source === "approval" ? at : null };
    if (sql.includes("FROM moments")) return { at: source === "moment" ? at : null };
    if (sql.includes("FROM scheduled")) return { due_at: source === "outbound" ? at : null };
    if (sql.includes("FROM artifacts")) return { at: source === "artifact" ? at : null };
    return undefined;
  });
  const handoff = { id: "h", node_id: "n", status: "waiting", expires_at: at };
  const db = {
    get,
    all: async () => (source === "handoff" ? [{ value_json: JSON.stringify(handoff) }] : []),
  } as unknown as SqliteDatabase;
  const scheduler = new TaskScheduler({
    db,
    now: () => now,
    executeTaskRun: vi.fn(),
    cancelActiveRunsForTask: vi.fn(),
  });
  const hub = {
    ctx: { storage },
    db,
    scheduler,
    now: () => now,
    clockOffsetMs: 0,
    operatingFrozen: false,
    alarmQueue: Promise.resolve(),
    guard: { nextProbe: vi.fn(async () => (source === "probe" ? at : undefined)) },
    modelRetryAt: source === "retry" ? at : 0,
    harness: { wake: () => ({ active: source === "heartbeat", at: source === "wake" ? at : 0 }) },
  };
  const sync = (active?: boolean) => UserHub.prototype["syncAlarm"].call(hub, active);
  return { at, hub, get, storage, sync };
};

describe("UserHub alarm wiring", () => {
  it.each([
    "heartbeat",
    "wake",
    "probe",
    "retry",
    "trigger",
    "approval",
    "moment",
    "outbound",
    "handoff",
    "artifact",
  ])("sets the alarm when only %s is positive", async (source) => {
    const { at, sync, storage } = alarmFixture(source);
    await sync();
    expect(storage.setAlarm).toHaveBeenCalledExactlyOnceWith(at);
    expect(storage.deleteAlarm).not.toHaveBeenCalled();
  });

  it("deletes the alarm when all candidates are absent or zero", async () => {
    const { sync, storage, hub } = alarmFixture();
    expect(await hub.scheduler.nextAlarmAt(0, { retryAt: -1 })).toBeNull();
    await sync();
    expect(storage.deleteAlarm).toHaveBeenCalledOnce();
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it("deletes without reading deadlines when frozen, even with a forced heartbeat", async () => {
    const { sync, storage, hub, get } = alarmFixture("trigger");
    hub.operatingFrozen = true;
    await sync(true);
    expect(get).not.toHaveBeenCalled();
    expect(hub.guard.nextProbe).not.toHaveBeenCalled();
    expect(storage.deleteAlarm).toHaveBeenCalledOnce();
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it("serializes writes and continues after a rejected alarm update", async () => {
    const { sync, storage, hub } = alarmFixture();
    let rejectWrite!: (error: Error) => void;
    const writing = new Promise<void>((resolve) => {
      storage.setAlarm.mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectWrite = reject;
            resolve();
          }),
      );
    });
    const first = sync(true);
    const second = sync(false);
    await writing;
    expect(hub.guard.nextProbe).toHaveBeenCalledOnce();
    expect(storage.deleteAlarm).not.toHaveBeenCalled();
    rejectWrite(new Error("storage unavailable"));
    await expect(first).rejects.toThrow("storage unavailable");
    await second;
    expect(storage.deleteAlarm).toHaveBeenCalledOnce();
  });
});
