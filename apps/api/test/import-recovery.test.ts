import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it as rawIt, vi } from "vitest";
import { ShiguangSessionMetaDoc } from "../src/agent/pi-extension";
import { MEMORY_IMPORT_TOOL_NAMES } from "../src/agent/profile";
import { writeMemoryFile } from "../src/durable/repos/memory";
import {
  createTaskRow,
  enqueueTaskRunIdempotent,
  getTaskRow,
  getTaskRunRow,
  isMemoryImportBindingValid,
} from "../src/durable/repos/tasks";
import { UserHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import worker from "../src/index";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;
const { USER_HUB, MEDIA } = bindings;
const origin = "https://localhost";
let activeDb: DurableObjectSqliteDatabase;

const makeOwner = async (targetEnv: Env = bindings) => {
  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  const cookie = `${SESSION_COOKIE}=${token}`;
  const importUpload = (filename: string, body: string, organize = "true") => {
    const form = new FormData();
    form.append("file", new File([body], filename, { type: "text/markdown" }));
    form.append("folder", "资料");
    form.append("organize", organize);
    return worker.fetch(
      new Request(`${origin}/api/memories/import`, {
        method: "POST",
        headers: { cookie, origin },
        body: form,
      }),
      targetEnv,
      createExecutionContext(),
    );
  };
  const api = (path: string, method = "GET", body?: unknown) =>
    worker.fetch(
      new Request(origin + path, {
        method,
        headers: {
          cookie,
          origin,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      targetEnv,
      createExecutionContext(),
    );
  return { api, importUpload };
};

const snapshotCounts = async (db: DurableObjectSqliteDatabase) => {
  const count = async (sql: string) => Number((await db.get<{ n: number }>(sql))?.n ?? 0);
  return {
    tasks: await count(`SELECT COUNT(*) AS n FROM tasks`),
    runs: await count(`SELECT COUNT(*) AS n FROM task_runs`),
    outbox: await count(`SELECT COUNT(*) AS n FROM outbox`),
    memoryFiles: await count(`SELECT COUNT(*) AS n FROM memory_files`),
    usageLogs: await count(`SELECT COUNT(*) AS n FROM usage_logs`),
    runTraces: await count(`SELECT COUNT(*) AS n FROM run_traces`),
    piConversations: await count(`SELECT COUNT(*) AS n FROM pi_conversations`),
  };
};

const attachSideEffectSpies = (hub: UserHub) => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  let modelCalls = 0;
  const origGetProvider = hub["models"].getProvider.bind(hub["models"]);
  vi.spyOn(hub["models"], "getProvider").mockImplementation((id) => {
    const provider = origGetProvider(id);
    if (!provider) return provider;
    return {
      ...provider,
      stream: (...args: Parameters<typeof provider.stream>) => {
        modelCalls++;
        return provider.stream(...args);
      },
      streamSimple: (...args: Parameters<typeof provider.streamSimple>) => {
        modelCalls++;
        return provider.streamSimple(...args);
      },
    };
  });
  const broadcastSpy = vi.spyOn(
    hub as unknown as { broadcast: (...args: unknown[]) => Promise<boolean> },
    "broadcast",
  );
  const pushSpy = vi.spyOn(
    hub as unknown as { pushOffline: (...args: unknown[]) => Promise<void> },
    "pushOffline",
  );
  const outboundSpy = vi.spyOn(
    hub as unknown as { dispatchChannelOutbound: (...args: unknown[]) => Promise<unknown> },
    "dispatchChannelOutbound",
  );
  return () => ({
    fetch: fetchSpy.mock.calls.length,
    model: modelCalls,
    broadcast: broadcastSpy.mock.calls.length,
    push: pushSpy.mock.calls.length,
    outbound: outboundSpy.mock.calls.length,
  });
};

beforeEach(async () => {
  await reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const runInHub = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  const stub = USER_HUB.get(USER_HUB.newUniqueId());
  return runInDurableObject(stub, async (instance, state) => {
    await instance.bootstrap();
    activeDb = new DurableObjectSqliteDatabase(state.storage);
    return fn();
  });
};

const it = ((name: string, fn: (...args: unknown[]) => unknown, timeout?: number) =>
  rawIt(
    name,
    async (...args: unknown[]) => {
      await runInHub(() => fn(...args));
    },
    timeout,
  )) as unknown as typeof rawIt;
it.each = ((cases: readonly unknown[]) => {
  const each = rawIt.each(cases as never);
  return ((name: string, fn: (...args: unknown[]) => unknown, timeout?: number) =>
    each(
      name,
      async (...args: unknown[]) => {
        await runInHub(() => fn(...args));
      },
      timeout,
    )) as unknown as ReturnType<typeof rawIt.each>;
}) as unknown as typeof rawIt.each;

const newDb = async () => {
  const db = activeDb;
  await db.exec(`
    DELETE FROM task_triggers;
    DELETE FROM task_runs;
    DELETE FROM tasks;
  `);
  return db;
};

describe("memory import recovery bindings", () => {
  it("persists the source note and original reference into the task and run", async () => {
    const db = await newDb();
    const key = "media/owner/imports/00000000-0000-4000-8000-000000000000.md";
    const task = await createTaskRow(
      db,
      {
        kind: "one_off",
        title: "整理导入",
        prompt: "读取导入笔记 notes/source.md",
        source: "memory_import",
        memoryImportPath: "notes/source.md",
        memoryImportAttachmentRefs: [key],
      },
      100,
    );
    const { run } = await enqueueTaskRunIdempotent(
      db,
      { taskId: task.id, triggerSource: "memory_import", triggerType: "background_task" },
      101,
    );
    const afterRestartTask = await getTaskRow(db, task.id);
    const afterRestartRun = await getTaskRunRow(db, run.id);
    expect(afterRestartTask).toMatchObject({
      source: "memory_import",
      memory_import_path: "notes/source.md",
      memory_import_attachment_refs_json: JSON.stringify([key]),
    });
    expect(afterRestartRun).toMatchObject({
      memory_import_path: "notes/source.md",
      memory_import_attachment_refs_json: JSON.stringify([key]),
    });
  });

  it("rejects missing, replaced, and mismatched originals before a resumed run", () => {
    const keyA = "media/owner/imports/00000000-0000-4000-8000-000000000000.md";
    const keyB = "media/owner/imports/00000000-0000-4000-8000-000000000001.md";
    const binding = { path: "notes/source.md", refs: [keyA] };
    expect(
      isMemoryImportBindingValid({
        binding,
        note: { path: "notes/source.md", content: `[下载原件](/api/media/${keyA})` },
        originalPresent: true,
      }),
    ).toBe(true);
    expect(
      isMemoryImportBindingValid({
        binding,
        note: { path: "notes/source.md", content: `[下载原件](/api/media/${keyA})` },
        originalPresent: false,
      }),
    ).toBe(false);
    expect(
      isMemoryImportBindingValid({
        binding,
        note: { path: "notes/source.md", content: `[下载原件](/api/media/${keyB})` },
        originalPresent: true,
      }),
    ).toBe(false);
    expect(
      isMemoryImportBindingValid({
        binding,
        note: { path: "notes/replaced.md", content: `[下载原件](/api/media/${keyA})` },
        originalPresent: true,
      }),
    ).toBe(false);
  });
});

describe("memory import DO restart recovery", () => {
  rawIt(
    "claims an enqueued memory_import run after a real DO restart with ONLY organizer tools",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("import-restart-valid"));
      const key = "media/owner/imports/11111111-1111-4111-8111-111111111111.md";
      await MEDIA.put(key, "# Import source\nRemember this.", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "source.md",
          key,
          folder: "资料",
          text: "Remember this.",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);
        const task = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: "整理导入的记忆",
            prompt: `读取导入笔记 ${note.path}`,
            status: "queued",
            source: "memory_import",
            originChannel: "web",
            targetChannel: "web",
            memoryImportPath: note.path,
            memoryImportAttachmentRefs: [key],
          },
          Date.now(),
        );
        const { run } = await enqueueTaskRunIdempotent(
          db,
          {
            taskId: task.id,
            sessionKind: "task",
            status: "queued",
            triggerType: "background_task",
            triggerSource: "memory_import",
            sourceChannel: "web",
            targetChannel: "web",
          },
          Date.now(),
        );

        // Cold-restart a brand-new UserHub DO instance against the same durable storage.
        const restarted = new UserHub(state, bindings);
        expect(restarted).not.toBe(hub);
        await restarted.bootstrap();
        await restarted["drainTasks"]();

        const claimedRun = await getTaskRunRow(db, run.id);
        expect(claimedRun).toBeTruthy();
        expect(claimedRun?.conversation_id).not.toBeNull();
        expect(claimedRun?.task_id).toBe(task.id);

        const conv = await restarted["harness"].conversation(
          claimedRun!.conversation_id as ConversationId,
          BACKGROUND_CONTEXT,
        );
        expect(conv).toBeTruthy();
        const agent = await conv!.agent(BACKGROUND_CONTEXT);
        const meta = await restarted["harness"].snapshot(
          ShiguangSessionMetaDoc,
          conv!.id,
          BACKGROUND_CONTEXT,
        );
        expect(meta?.source).toBe("memory_import");
        expect(meta?.importPath).toBe(note.path);
        expect(agent.tools.map((t) => t.name).sort()).toEqual([...MEMORY_IMPORT_TOOL_NAMES].sort());
      });
    },
  );

  rawIt(
    "refuses to start after DO restart when the original R2 attachment is missing, without widening permissions",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("import-restart-missing-r2"));
      const key = "media/owner/imports/22222222-2222-4222-8222-222222222222.md";
      await MEDIA.put(key, "original content", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "vanished.md",
          key,
          folder: "资料",
          text: "original content",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);
        const task = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: "整理导入的记忆",
            prompt: `读取导入笔记 ${note.path}`,
            status: "queued",
            source: "memory_import",
            originChannel: "web",
            targetChannel: "web",
            memoryImportPath: note.path,
            memoryImportAttachmentRefs: [key],
          },
          Date.now(),
        );
        const { run } = await enqueueTaskRunIdempotent(
          db,
          {
            taskId: task.id,
            sessionKind: "task",
            status: "queued",
            triggerType: "background_task",
            triggerSource: "memory_import",
            sourceChannel: "web",
            targetChannel: "web",
          },
          Date.now(),
        );

        // Remove original attachment from R2 and cold-restart DO before claiming.
        await MEDIA.delete(key);
        const restarted = new UserHub(state, bindings);
        await restarted.bootstrap();
        await restarted["drainTasks"]();

        const failedRun = await getTaskRunRow(db, run.id);
        expect(failedRun?.status).toBe("failed");
        expect(failedRun?.conversation_id).toBeNull();
      });
    },
  );

  rawIt(
    "refuses to start after DO restart when the source note no longer references the original attachment",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("import-restart-tampered-note"));
      const key = "media/owner/imports/33333333-3333-4333-8333-333333333333.md";
      await MEDIA.put(key, "original content", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "tampered.md",
          key,
          folder: "资料",
          text: "original content",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);
        const task = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: "整理导入的记忆",
            prompt: `读取导入笔记 ${note.path}`,
            status: "queued",
            source: "memory_import",
            originChannel: "web",
            targetChannel: "web",
            memoryImportPath: note.path,
            memoryImportAttachmentRefs: [key],
          },
          Date.now(),
        );
        const { run } = await enqueueTaskRunIdempotent(
          db,
          {
            taskId: task.id,
            sessionKind: "task",
            status: "queued",
            triggerType: "background_task",
            triggerSource: "memory_import",
            sourceChannel: "web",
            targetChannel: "web",
          },
          Date.now(),
        );
        // Overwrite the note to strip the original reference.
        await writeMemoryFile(
          db,
          { path: note.path, content_md: "stripped link", expected_version: note.version },
          "user",
          null,
          Date.now() + 1,
        );

        const restarted = new UserHub(state, bindings);
        await restarted.bootstrap();
        await restarted["drainTasks"]();

        const failedRun = await getTaskRunRow(db, run.id);
        expect(failedRun?.status).toBe("failed");
        expect(failedRun?.conversation_id).toBeNull();
      });
    },
  );
});

describe("memory import under Recovery Mode (#58)", () => {
  rawIt(
    "completes synthetic HTTP memory import with bound attachment and organizer-only tools in normal mode",
    async () => {
      const { importUpload } = await makeOwner();
      const res = await importUpload("synthetic-normal.md", "# 合成笔记\n小满喜欢去植物园。");
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        file: { path: string };
        r2_key: string;
        task_id?: string;
      };
      expect(body.task_id).toBeTruthy();

      const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
      await runInDurableObject(hub, async (instance, state) => {
        await instance.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const task = await getTaskRow(db, body.task_id!);
        expect(task).toMatchObject({
          source: "memory_import",
          status: "done",
          memory_import_path: body.file.path,
          memory_import_attachment_refs_json: JSON.stringify([body.r2_key]),
        });
        const runs = await db.all<{ conversation_id: number | null; status: string }>(
          `SELECT conversation_id, status FROM task_runs WHERE task_id = ?`,
          body.task_id!,
        );
        expect(runs).toHaveLength(1);
        expect(runs[0]?.conversation_id).not.toBeNull();
        expect(runs[0]?.status).toBe("done");

        const conv = await instance["harness"].conversation(
          runs[0]!.conversation_id as ConversationId,
          BACKGROUND_CONTEXT,
        );
        const agent = await conv!.agent(BACKGROUND_CONTEXT);
        const meta = await instance["harness"].snapshot(
          ShiguangSessionMetaDoc,
          conv!.id,
          BACKGROUND_CONTEXT,
        );
        expect(meta?.source).toBe("memory_import");
        expect(meta?.importPath).toBe(body.file.path);
        expect(agent.tools.map((t) => t.name).sort()).toEqual([...MEMORY_IMPORT_TOOL_NAMES].sort());
      });
    },
  );

  rawIt(
    "blocks HTTP POST /api/memories/import across sticky freeze, RECOVERY_MODE, and MAINTENANCE_MODE with zero side effects",
    async () => {
      const cases = [
        { env: bindings, sticky: true },
        { env: { ...bindings, RECOVERY_MODE: "true" } as Env, sticky: false },
        { env: { ...bindings, MAINTENANCE_MODE: "true" } as Env, sticky: false },
      ];
      for (const mode of cases) {
        await reset();
        const { api, importUpload } = await makeOwner(mode.env);
        const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
        await runInDurableObject(hub, async (instance) => {
          await instance.bootstrap();
        });
        if (mode.sticky) {
          expect(
            (
              await api("/api/settings/security/recovery/freeze", "POST", {
                reason: "v01_http_block",
              })
            ).status,
          ).toBe(200);
        }
        await runInDurableObject(hub, async (instance, state) => {
          const db = new DurableObjectSqliteDatabase(state.storage);
          const sideEffects = attachSideEffectSpies(instance);
          const before = await snapshotCounts(db);
          const r2Before = (await MEDIA.list({ prefix: "media/owner/imports/" })).objects.length;

          const res = await importUpload("blocked.md", "# Should not persist");
          expect(res.status).toBe(503);
          expect(await res.json()).toMatchObject({ error: { code: "RECOVERY_MODE" } });

          expect(await snapshotCounts(db)).toEqual(before);
          expect((await MEDIA.list({ prefix: "media/owner/imports/" })).objects.length).toBe(
            r2Before,
          );
          expect(sideEffects()).toEqual({
            fetch: 0,
            model: 0,
            broadcast: 0,
            push: 0,
            outbound: 0,
          });
        });
      }
    },
  );

  rawIt("blocks direct DO importMemory while frozen with zero DB writes", async () => {
    const hub = USER_HUB.get(USER_HUB.idFromName("v01-import-memory-frozen"));
    const key = "media/owner/imports/44444444-4444-4444-8444-444444444444.md";
    await MEDIA.put(key, "# synthetic", { httpMetadata: { contentType: "text/markdown" } });

    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      await instance.freezeRecovery("v01_direct_import");
      const db = new DurableObjectSqliteDatabase(state.storage);
      const sideEffects = attachSideEffectSpies(instance);
      const before = await snapshotCounts(db);

      await expect(
        instance.importMemory({
          name: "frozen.md",
          key,
          folder: "资料",
          text: "synthetic",
          warning: undefined,
        }),
      ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });

      expect(await snapshotCounts(db)).toEqual(before);
      expect(sideEffects()).toEqual({
        fetch: 0,
        model: 0,
        broadcast: 0,
        push: 0,
        outbound: 0,
      });
    });
  });

  rawIt(
    "keeps pre-freeze queued memory_import runs idle across freeze, cold restarts, and reconcile before restoring normal import on explicit unfreeze",
    async () => {
      const hub = USER_HUB.get(USER_HUB.idFromName("v01-queued-freeze-restart"));
      const key = "media/owner/imports/55555555-5555-4555-8555-555555555555.md";
      const afterKey = "media/owner/imports/66666666-6666-4666-8666-666666666666.md";
      await MEDIA.put(key, "# queued before freeze", {
        httpMetadata: { contentType: "text/markdown" },
      });
      await MEDIA.put(afterKey, "# imported after unfreeze", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(hub, async (instance, state) => {
        await instance.bootstrap();
        const note = await instance.importMemory({
          name: "queued.md",
          key,
          folder: "资料",
          text: "queued before freeze",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);
        const task = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: "整理导入的记忆",
            prompt: `读取导入笔记 ${note.path}`,
            status: "queued",
            source: "memory_import",
            originChannel: "web",
            targetChannel: "web",
            memoryImportPath: note.path,
            memoryImportAttachmentRefs: [key],
          },
          Date.now(),
        );
        const { run } = await enqueueTaskRunIdempotent(
          db,
          {
            taskId: task.id,
            sessionKind: "task",
            status: "queued",
            triggerType: "background_task",
            triggerSource: "memory_import",
            sourceChannel: "web",
            targetChannel: "web",
          },
          Date.now(),
        );

        await instance.freezeRecovery("v01_queued_then_freeze");
        const beforeFreezeOps = await snapshotCounts(db);
        const freezeEffects = attachSideEffectSpies(instance);
        await instance.alarm();
        await expect(instance.tickScheduler()).rejects.toThrow(/冻结/);
        expect(await state.storage.getAlarm()).toBeNull();
        expect(await snapshotCounts(db)).toEqual(beforeFreezeOps);
        expect(await getTaskRunRow(db, run.id)).toMatchObject({
          status: "queued",
          conversation_id: null,
        });
        expect(freezeEffects()).toEqual({
          fetch: 0,
          model: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
        });

        const restartedExt = new UserHub(state, { ...bindings, RECOVERY_MODE: "true" });
        await restartedExt.bootstrap();
        const extEffects = attachSideEffectSpies(restartedExt);
        await restartedExt.alarm();
        await expect(restartedExt.tickScheduler()).rejects.toThrow(/冻结/);
        expect((await restartedExt.getRecoveryStatus()).frozen).toBe(true);
        expect(extEffects()).toEqual({
          fetch: 0,
          model: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
        });

        const restartedSticky = new UserHub(state, bindings);
        await restartedSticky.bootstrap();
        const stickyEffects = attachSideEffectSpies(restartedSticky);
        await restartedSticky.alarm();
        await expect(restartedSticky.tickScheduler()).rejects.toThrow(/冻结/);
        expect((await restartedSticky.getRecoveryStatus()).frozen).toBe(true);
        expect(await snapshotCounts(db)).toEqual(beforeFreezeOps);
        expect(await getTaskRunRow(db, run.id)).toMatchObject({
          status: "queued",
          conversation_id: null,
        });
        expect(stickyEffects()).toEqual({
          fetch: 0,
          model: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
        });

        const rec = await restartedSticky.reconcileRecovery({ audit_reference: "v01-audit" });
        expect(
          (
            await restartedSticky.unfreezeRecovery({
              confirm_verified: true,
              reconciliation_id: rec.reconciliation_id,
            })
          ).frozen,
        ).toBe(false);
        await restartedSticky.tickScheduler();
        expect(await getTaskRow(db, task.id)).toMatchObject({ status: "cancelled" });
        expect(await getTaskRunRow(db, run.id)).toMatchObject({
          status: "cancelled",
          conversation_id: null,
        });

        const restoredNote = await restartedSticky.importMemory({
          name: "restored.md",
          key: afterKey,
          folder: "资料",
          text: "imported after unfreeze",
          warning: undefined,
        });
        const organized = await restartedSticky.organizeImport({
          name: "restored.md",
          path: restoredNote.path,
          imageKey: null,
          automatic: false,
        });
        expect(organized.source).toBe("memory_import");
        expect(await getTaskRow(db, organized.id)).toMatchObject({
          source: "memory_import",
          memory_import_path: restoredNote.path,
          memory_import_attachment_refs_json: JSON.stringify([afterKey]),
        });
      });
    },
  );
});
