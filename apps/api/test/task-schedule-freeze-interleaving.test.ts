import { Harness } from "@earendil-works/pi-durable";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBotProfile } from "../src/durable/repos/settings";
import { getTaskRow } from "../src/durable/repos/tasks";
import { listTriggersForTask } from "../src/durable/repos/triggers";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";

const bindings = env as unknown as Env;

interface HostScheduleTools {
  createSchedule: (input: {
    title: string;
    prompt: string;
    triggerKind: "once" | "cron";
    cronExpr?: string;
    timezone: string;
    targetChannel: "web";
  }) => Promise<{ trigger: { id: string; cron_expr: string | null }; task: { id: string } }>;
  updateSchedule: (
    scheduleId: string,
    patch: { cronExpr?: string | null; title?: string },
  ) => Promise<{ trigger: { id: string; cron_expr: string | null }; task: { id: string } } | null>;
}

interface SqlTx {
  get: <T>(sql: string, ...params: unknown[]) => Promise<T>;
  run: (sql: string, ...params: unknown[]) => Promise<void>;
  runCounted: (sql: string, ...params: unknown[]) => Promise<number>;
}

interface TestableHub {
  ready: Promise<void>;
  db: Parameters<typeof getTaskRow>[0] & {
    transaction: <T>(fn: (tx: SqlTx) => Promise<T>) => Promise<T>;
  };
  scheduler: {
    nextAlarmAt: (probeAt: number | null, opts?: unknown) => Promise<number | null>;
  };
  harness: { wake: () => { active: boolean; at?: number } };
  operatingFrozen: boolean;
  runtimeFence: number;
  ctx: DurableObjectState;
  createHost: () => HostScheduleTools;
  freezeRecovery: (reason: string) => Promise<{ frozen: boolean }>;
  reconcileRecovery: (evidence: {
    audit_reference: string;
    deleted_moment_ids: string[];
    revoked_artifact_ids: string[];
    completed_external_ops: Array<{ outbox_id: string; channel: "feishu" }>;
    unknown_outcome_ops: Array<{ outbox_id: string }>;
  }) => Promise<{ reconciliation_id: string }>;
  unfreezeRecovery: (input: {
    confirm_verified: boolean;
    reconciliation_id: string;
  }) => Promise<{ frozen: boolean }>;
  syncAlarm: () => Promise<void>;
  openHarness: () => Promise<void>;
}

const isScheduleSql = (sql: string) =>
  /\b(tasks|task_triggers|bot_profile)\b/i.test(sql) &&
  !/UPDATE task_triggers SET enabled = 0, updated_at = \? WHERE enabled = 1/i.test(sql) &&
  !/UPDATE tasks SET schedule_status = 'paused'/i.test(sql) &&
  !/UPDATE tasks SET status = 'cancelled', updated_at = \? WHERE status IN/i.test(sql) &&
  !/INSERT OR IGNORE INTO (bot_profile|tasks|task_triggers)/i.test(sql);

const seedRoutine = async (hub: TestableHub, title = "交错测试例行", cron = "0 18 * * 5") =>
  hub.createHost().createSchedule({
    title,
    prompt: "验证确定性冻结交错",
    triggerKind: "cron",
    cronExpr: cron,
    timezone: "Asia/Shanghai",
    targetChannel: "web",
  });

const unfreezeHub = async (hub: TestableHub, ref: string) => {
  const reconciled = await hub.reconcileRecovery({
    audit_reference: ref,
    deleted_moment_ids: [],
    revoked_artifact_ids: [],
    completed_external_ops: [],
    unknown_outcome_ops: [],
  });
  const unfrozen = await hub.unfreezeRecovery({
    confirm_verified: true,
    reconciliation_id: reconciled.reconciliation_id,
  });
  expect(unfrozen.frozen).toBe(false);
};

const spyTx = (
  hub: TestableHub,
  hooks: {
    onAfterGet?: (sql: string) => void;
    onAfterWrite?: (sql: string) => void;
    onWriteWhileFrozen: (detail: string) => void;
  },
) => {
  const origTx = hub.db.transaction.bind(hub.db);
  return vi.spyOn(hub.db, "transaction").mockImplementation(async (fn) =>
    origTx(async (tx) => {
      const origGet = tx.get.bind(tx);
      const origRun = tx.run.bind(tx);
      const origRunCounted = tx.runCounted.bind(tx);
      tx.get = async <T>(sql: string, ...args: unknown[]) => {
        const row = await origGet<T>(sql, ...args);
        hooks.onAfterGet?.(sql);
        return row;
      };
      tx.run = async (sql: string, ...args: unknown[]) => {
        if (hub.operatingFrozen && isScheduleSql(sql)) {
          hooks.onWriteWhileFrozen(`tx.run: ${sql}`);
        }
        await origRun(sql, ...args);
        hooks.onAfterWrite?.(sql);
      };
      tx.runCounted = async (sql: string, ...args: unknown[]) => {
        if (hub.operatingFrozen && isScheduleSql(sql)) {
          hooks.onWriteWhileFrozen(`tx.runCounted: ${sql}`);
        }
        const changes = await origRunCounted(sql, ...args);
        hooks.onAfterWrite?.(sql);
        return changes;
      };
      return fn(tx);
    }),
  );
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("#112 deterministic freeze interleaving regressions", () => {
  it("aborts and rolls back HTTP updateTask when freeze starts right after tx.get", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub);
      const violations: string[] = [];
      let freeze: Promise<{ frozen: boolean }> | null = null;
      const spy = spyTx(hub, {
        onAfterGet: (sql) => {
          if (!freeze && /FROM tasks WHERE id/i.test(sql)) {
            freeze = hub.freezeRecovery("restore_drill");
          }
        },
        onWriteWhileFrozen: (d) => violations.push(d),
      });
      try {
        await expect(
          instance.updateTask(seeded.task.id, { title: "changed", crons: ["5 19 * * 1"] }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await freeze;
      } finally {
        spy.mockRestore();
      }
      expect(violations).toEqual([]);
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");
      expect((await listTriggersForTask(hub.db, seeded.task.id))[0]?.cron_expr).toBe("0 18 * * 5");

      await unfreezeHub(hub, "audit-patch-get");
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");
    });
  });

  it("aborts HTTP deleteTask when freeze starts right after tx.get", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub);
      const violations: string[] = [];
      let freeze: Promise<{ frozen: boolean }> | null = null;
      const spy = spyTx(hub, {
        onAfterGet: (sql) => {
          if (!freeze && /FROM tasks WHERE id/i.test(sql)) {
            freeze = hub.freezeRecovery("restore_drill");
          }
        },
        onWriteWhileFrozen: (d) => violations.push(d),
      });
      try {
        await expect(instance.deleteTask(seeded.task.id)).rejects.toMatchObject({
          status: 503,
          code: "RECOVERY_MODE",
        });
        await freeze;
      } finally {
        spy.mockRestore();
      }
      expect(violations).toEqual([]);
      expect(await getTaskRow(hub.db, seeded.task.id)).not.toBeNull();
    });
  });

  it("aborts Host updateSchedule step 1 when freeze starts right after reading trigger in tx.get", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub);
      const host = hub.createHost();
      const violations: string[] = [];
      let freeze: Promise<{ frozen: boolean }> | null = null;
      const spy = spyTx(hub, {
        onAfterGet: (sql) => {
          if (!freeze && /FROM task_triggers WHERE id/i.test(sql)) {
            freeze = hub.freezeRecovery("restore_drill");
          }
        },
        onWriteWhileFrozen: (d) => violations.push(d),
      });
      try {
        await expect(
          host.updateSchedule(seeded.trigger.id, {
            cronExpr: "5 19 * * 1",
            title: "should_not_apply",
          }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await freeze;
      } finally {
        spy.mockRestore();
      }
      expect(violations).toEqual([]);
      expect((await listTriggersForTask(hub.db, seeded.task.id))[0]?.cron_expr).toBe("0 18 * * 5");
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");
    });
  });

  it("rolls back HTTP updateTask when fence invalidates after last SQL write and before commit", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub);
      const violations: string[] = [];
      let tripped = false;
      const spy = spyTx(hub, {
        onAfterWrite: (sql) => {
          if (!tripped && /UPDATE\s+tasks\s+SET\s+crons_json\s*=/i.test(sql)) {
            tripped = true;
            // 末次业务写入完成、transaction 尚未返回提交前失效代际。
            hub.runtimeFence += 1;
          }
        },
        onWriteWhileFrozen: (d) => violations.push(d),
      });
      try {
        await expect(
          instance.updateTask(seeded.task.id, { title: "must_rollback", crons: ["10 20 * * 2"] }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
      } finally {
        spy.mockRestore();
      }
      expect(tripped).toBe(true);
      expect(violations).toEqual([]);
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");
      expect((await listTriggersForTask(hub.db, seeded.task.id))[0]?.cron_expr).toBe("0 18 * * 5");
    });
  });

  it("keeps step 1 when freeze starts between Host updateSchedule steps and blocks briefing writeback", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const host = hub.createHost();
      const seeded = await seedRoutine(hub);
      const origBefore = await getBotProfile(hub.db);

      // Step-between freeze on ordinary routine: step 1 commits, freeze starts before step 2 begins.
      const violations: string[] = [];
      let freezeBetween: Promise<{ frozen: boolean }> | null = null;
      const origTxStep = hub.db.transaction.bind(hub.db);
      const stepSpy = vi.spyOn(hub.db, "transaction").mockImplementation(async (fn) => {
        let sawTriggerUpdate = false;
        const result = await origTxStep(async (tx) => {
          const origRun = tx.run.bind(tx);
          tx.run = async (sql: string, ...args: unknown[]) => {
            if (hub.operatingFrozen && isScheduleSql(sql)) {
              violations.push(`tx.run: ${sql}`);
            }
            if (/UPDATE\s+task_triggers/i.test(sql)) sawTriggerUpdate = true;
            return origRun(sql, ...args);
          };
          return fn(tx);
        });
        // 第 1 步事务已提交后、第 2 步事务开始前启动冻结。
        if (sawTriggerUpdate && !freezeBetween) {
          freezeBetween = hub.freezeRecovery("between_steps");
        }
        return result;
      });
      try {
        await expect(
          host.updateSchedule(seeded.trigger.id, {
            cronExpr: "5 19 * * 1",
            title: "step2_blocked",
          }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await freezeBetween;
      } finally {
        stepSpy.mockRestore();
      }
      expect(violations).toEqual([]);
      // 分步写入语义：冻结前已提交的触发器步骤保留，冻结后任务标题未改。
      expect((await listTriggersForTask(hub.db, seeded.task.id))[0]?.cron_expr).toBe("5 19 * * 1");
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");

      await unfreezeHub(hub, "audit-step-between");
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");

      // Freeze right after syncTaskScheduleSummary commits and before briefing time writeback begins.
      let freezeBriefing: Promise<{ frozen: boolean }> | null = null;
      const briefingSpy = vi.spyOn(hub.db, "transaction").mockImplementation(async (fn) => {
        let sawSummary = false;
        const result = await origTxStep(async (tx) => {
          const origRun = tx.run.bind(tx);
          tx.run = async (sql: string, ...args: unknown[]) => {
            if (hub.operatingFrozen && isScheduleSql(sql)) {
              violations.push(`tx.run: ${sql}`);
            }
            if (/UPDATE\s+tasks\s+SET\s+crons_json\s*=/i.test(sql)) sawSummary = true;
            return origRun(sql, ...args);
          };
          return fn(tx);
        });
        if (sawSummary && !freezeBriefing) {
          freezeBriefing = hub.freezeRecovery("before_briefing_sync");
        }
        return result;
      });
      try {
        await expect(
          host.updateSchedule("sys_morning_briefing", { cronExpr: "22 6 * * *" }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await freezeBriefing;
      } finally {
        briefingSpy.mockRestore();
      }
      expect(violations).toEqual([]);
      expect((await getBotProfile(hub.db)).briefing_time).toBe(origBefore.briefing_time);
    });
  });

  it("never calls setAlarm when freeze starts after scheduler.nextAlarmAt returns", async () => {
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const origNext = hub.scheduler.nextAlarmAt.bind(hub.scheduler);
      const setAlarmSpy = vi.spyOn(state.storage, "setAlarm");
      const deleteAlarmSpy = vi.spyOn(state.storage, "deleteAlarm");
      let freeze: Promise<{ frozen: boolean }> | null = null;
      const nextSpy = vi.spyOn(hub.scheduler, "nextAlarmAt").mockImplementation(async (...args) => {
        const at = await origNext(...args);
        if (!freeze) {
          freeze = hub.freezeRecovery("alarm_race");
        }
        return at;
      });
      try {
        await hub.syncAlarm();
        await freeze;
      } finally {
        nextSpy.mockRestore();
      }
      expect(setAlarmSpy).not.toHaveBeenCalled();
      expect(deleteAlarmSpy).toHaveBeenCalled();
      expect(await state.storage.getAlarm()).toBeNull();
      setAlarmSpy.mockRestore();
      deleteAlarmSpy.mockRestore();
    });
  });

  it("ignores delayed onWake from closed old Harness while keeping rebuilt Host and new Harness working after unfreeze", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const oldHost = hub.createHost();

      const capturedOnWake: Array<(wake: { active: boolean; at?: number }) => void> = [];
      const origOpen = Harness.open.bind(Harness);
      const openSpy = vi
        .spyOn(Harness, "open")
        .mockImplementation(async (storage, opts, ...rest) => {
          if (opts && typeof opts.onWake === "function") {
            capturedOnWake.push(opts.onWake as (wake: { active: boolean; at?: number }) => void);
          }
          return origOpen(storage, opts, ...rest);
        });

      try {
        // 先打开一代 Harness 拿到其 onWake，再经冻结重建第二代 Harness 并解冻。
        await hub.openHarness();
        expect(capturedOnWake).toHaveLength(1);
        const oldOnWake = capturedOnWake[0]!;

        await hub.freezeRecovery("harness_rotation");
        expect(capturedOnWake.length).toBeGreaterThanOrEqual(2);
        const newOnWake = capturedOnWake[capturedOnWake.length - 1]!;

        await unfreezeHub(hub, "audit-harness-rotation");

        const syncAlarmSpy = vi.spyOn(hub, "syncAlarm");
        try {
          // 旧 Harness 的延迟 onWake 回调被 harnessGeneration 拒绝，不触发 syncAlarm。
          oldOnWake({ active: true, at: Date.now() + 60_000 });
          expect(syncAlarmSpy).not.toHaveBeenCalled();

          // 当前 Harness 的 onWake 正常工作。
          newOnWake({ active: false });
          expect(syncAlarmSpy).toHaveBeenCalledTimes(1);
        } finally {
          syncAlarmSpy.mockRestore();
        }

        // 保留/重建的 Host 在解冻后每次调用重新捕获新代际，正常执行新建与更新。
        const afterUnfreeze = await oldHost.createSchedule({
          title: "解冻后新任务",
          prompt: "应正常创建",
          triggerKind: "cron",
          cronExpr: "0 9 * * *",
          timezone: "Asia/Shanghai",
          targetChannel: "web",
        });
        const updated = await oldHost.updateSchedule(afterUnfreeze.trigger.id, {
          title: "解冻后修改成功",
        });
        expect(updated?.task.id).toBe(afterUnfreeze.task.id);
        expect((await getTaskRow(hub.db, afterUnfreeze.task.id))?.title).toBe("解冻后修改成功");
      } finally {
        openSpy.mockRestore();
      }
    });
  });
});
