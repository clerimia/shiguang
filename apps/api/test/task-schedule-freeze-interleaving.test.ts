import { Harness } from "@earendil-works/pi-durable";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as piExtension from "../src/agent/pi-extension";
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

interface TestableHub {
  ready: Promise<void>;
  db: Parameters<typeof getTaskRow>[0];
  scheduler: {
    nextAlarmAt: (probeAt: number | null, opts?: unknown) => Promise<number | null>;
  };
  operatingFrozen: boolean;
  runtimeFence: number;
  createHost: () => HostScheduleTools;
  createSchedulerGuard: () => {
    capture: () => Promise<unknown | null>;
    runIfActive: <T>(
      token: unknown,
      fn: (tx: { run: (sql: string, ...params: unknown[]) => Promise<void> }) => Promise<T>,
    ) => Promise<{ ok: true; value: T } | { ok: false }>;
  };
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
  !/^\s*SELECT\b/i.test(sql) &&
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

const spyStorageSql = (
  hub: TestableHub,
  state: DurableObjectState,
  hooks: {
    onAfterSql?: (sql: string) => void;
    onWriteWhileFrozen: (sql: string) => void;
  },
) => {
  const origExec = state.storage.sql.exec.bind(state.storage.sql);
  return vi.spyOn(state.storage.sql, "exec").mockImplementation((query: string, ...args) => {
    if (hub.operatingFrozen && isScheduleSql(query)) {
      hooks.onWriteWhileFrozen(query);
    }
    const cursor = origExec(query, ...args);
    hooks.onAfterSql?.(query);
    return cursor;
  });
};

const spyAfterTxMatching = (
  hub: TestableHub,
  state: DurableObjectState,
  pattern: RegExp,
  onAfterCommit: () => void,
) => {
  const origTx = state.storage.transaction.bind(state.storage);
  const origExec = state.storage.sql.exec.bind(state.storage.sql);
  let triggered = false;
  return vi.spyOn(state.storage, "transaction").mockImplementation(async (closure) => {
    let matched = false;
    const execSpy = vi
      .spyOn(state.storage.sql, "exec")
      .mockImplementation((query: string, ...args) => {
        if (pattern.test(query)) matched = true;
        return origExec(query, ...args);
      });
    try {
      const result = await origTx(closure);
      execSpy.mockRestore();
      if (matched && !triggered && !hub.operatingFrozen) {
        triggered = true;
        onAfterCommit();
      }
      return result;
    } finally {
      execSpy.mockRestore();
    }
  });
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("#112 deterministic freeze interleaving regressions", () => {
  it("aborts and rolls back HTTP updateTask when freeze starts right after reading task row", async () => {
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub);
      const violations: string[] = [];
      let freeze: Promise<{ frozen: boolean }> | null = null;
      const spy = spyStorageSql(hub, state, {
        onAfterSql: (sql) => {
          if (!freeze && /SELECT \* FROM tasks WHERE id/i.test(sql)) {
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

  it("aborts HTTP deleteTask when freeze starts right after reading task row", async () => {
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub);
      const violations: string[] = [];
      let freeze: Promise<{ frozen: boolean }> | null = null;
      const spy = spyStorageSql(hub, state, {
        onAfterSql: (sql) => {
          if (!freeze && /SELECT \* FROM tasks WHERE id/i.test(sql)) {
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

  it("aborts Host updateSchedule step 1 when freeze starts right after reading trigger row", async () => {
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub);
      const host = hub.createHost();
      const violations: string[] = [];
      let freeze: Promise<{ frozen: boolean }> | null = null;
      const spy = spyStorageSql(hub, state, {
        onAfterSql: (sql) => {
          if (!freeze && /SELECT \* FROM task_triggers WHERE id/i.test(sql)) {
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

  it("rolls back and returns RECOVERY_MODE when freeze fires after last check while native txn is still open, and preserves commit when commit finishes first", async () => {
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const seeded = await seedRoutine(hub, "提交窗口基线", "0 18 * * 5");

      // 方向 A：末次回调校验完成后、原生 storage.transaction 尚未完成提交前触发真实冻结。
      const origTx = state.storage.transaction.bind(state.storage);
      let freezeInCommitWindow: Promise<{ frozen: boolean }> | null = null;
      let sawCallbackReturned = false;
      let sawFreezeWhileOpen = false;
      let sawRollbackWhileOpen = false;
      const txSpy = vi.spyOn(state.storage, "transaction").mockImplementation((closure) =>
        origTx(async (txn) => {
          const origRollback = txn.rollback.bind(txn);
          let resolveRollback: (() => void) | null = null;
          const rollbackCalled = new Promise<void>((resolve) => {
            resolveRollback = resolve;
          });
          txn.rollback = () => {
            sawRollbackWhileOpen = true;
            sawFreezeWhileOpen = hub.operatingFrozen;
            origRollback();
            resolveRollback?.();
          };
          const result = await closure(txn);
          if (
            !freezeInCommitWindow &&
            result &&
            typeof result === "object" &&
            "ok" in result &&
            (result as { ok: boolean }).ok
          ) {
            sawCallbackReturned = true;
            // 此刻业务回调全部校验已通过，但原生事务句柄 txn 仍未提交。
            freezeInCommitWindow = hub.freezeRecovery("commit_window");
            await Promise.race([
              rollbackCalled,
              new Promise<never>((_, reject) =>
                setTimeout(
                  () => reject(new Error("expected freezeRecovery to rollback open tx")),
                  2_000,
                ),
              ),
            ]);
          }
          return result;
        }),
      );
      try {
        await expect(
          instance.updateTask(seeded.task.id, { title: "must_rollback", crons: ["10 20 * * 2"] }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await freezeInCommitWindow;
      } finally {
        txSpy.mockRestore();
      }
      expect(sawCallbackReturned).toBe(true);
      expect(sawFreezeWhileOpen).toBe(true);
      expect(sawRollbackWhileOpen).toBe(true);
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("提交窗口基线");
      expect((await listTriggersForTask(hub.db, seeded.task.id))[0]?.cron_expr).toBe("0 18 * * 5");

      // 方向 B：提交先完成后再冻结，已提交修改完整保留、冻结正常生效。
      await unfreezeHub(hub, "audit-commit-first");
      const updated = await instance.updateTask(seeded.task.id, {
        title: "committed_before_freeze",
        crons: ["15 19 * * 3"],
      });
      expect(updated?.title).toBe("committed_before_freeze");
      const frozen = await hub.freezeRecovery("after_commit");
      expect(frozen.frozen).toBe(true);
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("committed_before_freeze");
      expect((await listTriggersForTask(hub.db, seeded.task.id))[0]?.cron_expr).toBe("15 19 * * 3");
    });
  });

  it("keeps step 1 when freeze starts between Host updateSchedule steps and blocks briefing writeback", async () => {
    await runInDurableObject(getHub(bindings), async (instance, state) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const host = hub.createHost();
      const seeded = await seedRoutine(hub);
      const origBefore = await getBotProfile(hub.db);

      let freezeBetween: Promise<{ frozen: boolean }> | null = null;
      const stepSpy = spyAfterTxMatching(hub, state, /UPDATE\s+task_triggers/i, () => {
        freezeBetween = hub.freezeRecovery("between_steps");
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
      expect((await listTriggersForTask(hub.db, seeded.task.id))[0]?.cron_expr).toBe("5 19 * * 1");
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");

      await unfreezeHub(hub, "audit-step-between");
      expect((await getTaskRow(hub.db, seeded.task.id))?.title).toBe("交错测试例行");

      let freezeBriefing: Promise<{ frozen: boolean }> | null = null;
      const briefingSpy = spyAfterTxMatching(
        hub,
        state,
        /UPDATE\s+tasks\s+SET\s+crons_json\s*=/i,
        () => {
          freezeBriefing = hub.freezeRecovery("before_briefing_sync");
        },
      );
      try {
        await expect(
          host.updateSchedule("sys_morning_briefing", { cronExpr: "22 6 * * *" }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await freezeBriefing;
      } finally {
        briefingSpy.mockRestore();
      }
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
        if (!freeze) freeze = hub.freezeRecovery("alarm_race");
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

  it("ignores delayed old Harness onWake and keeps actual rebuilt openHarness Host usable after unfreeze", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;

      const capturedOnWake: Array<(wake: { active: boolean; at?: number }) => void> = [];
      const capturedHosts: HostScheduleTools[] = [];
      const origOpen = Harness.open.bind(Harness);
      const origExt = piExtension.createShiguangExtension;
      const openSpy = vi
        .spyOn(Harness, "open")
        .mockImplementation(async (storage, opts, ...rest) => {
          if (opts && typeof opts.onWake === "function") {
            capturedOnWake.push(opts.onWake as (wake: { active: boolean; at?: number }) => void);
          }
          return origOpen(storage, opts, ...rest);
        });
      const extSpy = vi.spyOn(piExtension, "createShiguangExtension").mockImplementation((host) => {
        capturedHosts.push(host as unknown as HostScheduleTools);
        return origExt(host);
      });

      try {
        await hub.openHarness();
        const oldOnWake = capturedOnWake[0]!;

        // 冻结期间 openHarness 实际新建了第二代 Host 与 Harness。
        await hub.freezeRecovery("harness_rotation");
        const rebuiltHost = capturedHosts[capturedHosts.length - 1]!;
        const newOnWake = capturedOnWake[capturedOnWake.length - 1]!;

        // 冻结期间重建出的 Host 依然拒绝写入。
        await expect(
          rebuiltHost.createSchedule({
            title: "冻结期拒绝",
            prompt: "p",
            triggerKind: "cron",
            cronExpr: "0 9 * * *",
            timezone: "Asia/Shanghai",
            targetChannel: "web",
          }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });

        await unfreezeHub(hub, "audit-harness-rotation");

        // 旧 Harness 延迟 onWake 被拒绝，新 Harness onWake 正常工作。
        const syncAlarmSpy = vi.spyOn(hub, "syncAlarm");
        try {
          oldOnWake({ active: true, at: Date.now() + 60_000 });
          expect(syncAlarmSpy).not.toHaveBeenCalled();
          newOnWake({ active: false });
          expect(syncAlarmSpy).toHaveBeenCalledTimes(1);
        } finally {
          syncAlarmSpy.mockRestore();
        }

        // 冻结期间重建的 Host 解冻后正常创建与更新。
        const created = await rebuiltHost.createSchedule({
          title: "重建Host创建",
          prompt: "应正常创建",
          triggerKind: "cron",
          cronExpr: "0 9 * * *",
          timezone: "Asia/Shanghai",
          targetChannel: "web",
        });
        const updated = await rebuiltHost.updateSchedule(created.trigger.id, {
          title: "重建Host更新成功",
        });
        expect(updated?.task.id).toBe(created.task.id);
        expect((await getTaskRow(hub.db, created.task.id))?.title).toBe("重建Host更新成功");
      } finally {
        openSpy.mockRestore();
        extSpy.mockRestore();
      }
    });
  });

  it("preserves shared runIfFenceActive callers (SchedulerGuard & TaskCreationService) across success, normal error, and freeze rollback", async () => {
    await runInDurableObject(getHub(bindings), async (instance) => {
      const hub = instance as unknown as TestableHub;
      await hub.ready;
      const guard = hub.createSchedulerGuard();
      const token = await guard.capture();
      expect(token).not.toBeNull();

      // 1) 成功路径
      const okRes = await guard.runIfActive(token, async (tx) => {
        await tx.run(
          `INSERT INTO app_config (key, value_json, encrypted, updated_at) VALUES (?, ?, 0, ?)`,
          "guard_ok_key",
          JSON.stringify({ ok: true }),
          Date.now(),
        );
        return "saved";
      });
      expect(okRes).toEqual({ ok: true, value: "saved" });
      expect(await hub.db.get(`SELECT key FROM app_config WHERE key = 'guard_ok_key'`)).toEqual({
        key: "guard_ok_key",
      });

      // 2) 普通业务异常原样传播且 SQLite 回滚
      const boom = new Error("ordinary_business_failure");
      await expect(
        guard.runIfActive(token, async (tx) => {
          await tx.run(
            `INSERT INTO app_config (key, value_json, encrypted, updated_at) VALUES (?, ?, 0, ?)`,
            "guard_err_key",
            JSON.stringify({ ok: false }),
            Date.now(),
          );
          throw boom;
        }),
      ).rejects.toBe(boom);
      expect(
        await hub.db.get(`SELECT key FROM app_config WHERE key = 'guard_err_key'`),
      ).toBeUndefined();

      // 3) 冻结回滚路径（SchedulerGuard 返回 { ok: false }，TaskCreationService 抛 503 RECOVERY_MODE）
      const seeded = await hub.createHost().createSchedule({
        title: "共享创建验证",
        prompt: "p",
        triggerKind: "cron",
        cronExpr: "0 9 * * *",
        timezone: "Asia/Shanghai",
        targetChannel: "web",
      });
      expect(seeded.task.id).toBeTruthy();

      await hub.freezeRecovery("shared_guard_freeze");
      const rejected = await guard.runIfActive(token, async (tx) => {
        await tx.run(
          `INSERT INTO app_config (key, value_json, encrypted, updated_at) VALUES (?, ?, 0, ?)`,
          "guard_frozen_key",
          JSON.stringify({ ok: false }),
          Date.now(),
        );
        return "should_not_commit";
      });
      expect(rejected).toEqual({ ok: false });
      expect(
        await hub.db.get(`SELECT key FROM app_config WHERE key = 'guard_frozen_key'`),
      ).toBeUndefined();

      await expect(
        instance.createTask({ kind: "one_off", title: "冻结创建", prompt: "p" }),
      ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
    });
  });
});
