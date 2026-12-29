import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it as rawIt, vi } from "vitest";
import { ShiguangSessionMetaDoc } from "../src/agent/pi-extension";
import { MEMORY_IMPORT_TOOL_NAMES } from "../src/agent/profile";
import { getOutboundDelivery } from "../src/durable/repos/outbox";
import { writeMemoryFile } from "../src/durable/repos/memory";
import {
  createTaskRow,
  enqueueTaskRunIdempotent,
  getTaskRow,
  getTaskRunRow,
  isMemoryImportBindingValid,
} from "../src/durable/repos/tasks";
import { createTriggerRow, getTriggerRow } from "../src/durable/repos/triggers";
import { UserHub } from "../src/durable/user-hub";
import * as pushService from "../src/services/push";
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

const snapshotImportTaskCounts = async (db: DurableObjectSqliteDatabase) => {
  const count = async (sql: string) => Number((await db.get<{ n: number }>(sql))?.n ?? 0);
  return {
    importTasks: await count(`SELECT COUNT(*) AS n FROM tasks WHERE source = 'memory_import'`),
    importRuns: await count(
      `SELECT COUNT(*) AS n FROM task_runs WHERE trigger_source = 'memory_import'`,
    ),
  };
};

const createDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const attachLifecycleObservers = () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  let modelCalls = 0;
  let execCalls = 0;
  let startConvCalls = 0;
  let sendWebPushCalls = 0;
  let sendBriefingPushCalls = 0;
  const wrappedModels = new WeakSet<object>();
  const wrapModels = (models: UserHub["models"]) => {
    if (!models || wrappedModels.has(models)) return;
    wrappedModels.add(models);
    const origStream = models.stream.bind(models);
    vi.spyOn(models, "stream").mockImplementation((...args: Parameters<typeof models.stream>) => {
      modelCalls++;
      return origStream(...args);
    });
    const origStreamSimple = models.streamSimple.bind(models);
    vi.spyOn(models, "streamSimple").mockImplementation(
      (...args: Parameters<typeof models.streamSimple>) => {
        modelCalls++;
        return origStreamSimple(...args);
      },
    );
    const origCompleteSimple = models.completeSimple.bind(models);
    vi.spyOn(models, "completeSimple").mockImplementation(
      (...args: Parameters<typeof models.completeSimple>) => {
        modelCalls++;
        return origCompleteSimple(...args);
      },
    );
    const origGetProvider = models.getProvider.bind(models);
    vi.spyOn(models, "getProvider").mockImplementation((id) => {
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
  };
  const origOpenHarness = UserHub.prototype["openHarness"];
  vi.spyOn(
    UserHub.prototype as unknown as { openHarness: () => Promise<void> },
    "openHarness",
  ).mockImplementation(async function (this: UserHub) {
    wrapModels(this["models"]);
    return origOpenHarness.call(this);
  });
  const origExec = UserHub.prototype["executeScheduledRun"];
  vi.spyOn(
    UserHub.prototype as unknown as { executeScheduledRun: (...args: unknown[]) => Promise<void> },
    "executeScheduledRun",
  ).mockImplementation(async function (this: UserHub, ...args: unknown[]) {
    execCalls++;
    return (origExec as (...a: unknown[]) => Promise<void>).apply(this, args);
  });
  const origStartConv = UserHub.prototype["startWorkerConversation"];
  vi.spyOn(
    UserHub.prototype as unknown as {
      startWorkerConversation: (...args: unknown[]) => Promise<void>;
    },
    "startWorkerConversation",
  ).mockImplementation(async function (this: UserHub, ...args: unknown[]) {
    startConvCalls++;
    return (origStartConv as (...a: unknown[]) => Promise<void>).apply(this, args);
  });
  const broadcastSpy = vi.spyOn(
    UserHub.prototype as unknown as { broadcast: (...args: unknown[]) => Promise<boolean> },
    "broadcast",
  );
  const pushSpy = vi.spyOn(
    UserHub.prototype as unknown as { pushOffline: (...args: unknown[]) => Promise<void> },
    "pushOffline",
  );
  const outboundSpy = vi.spyOn(
    UserHub.prototype as unknown as {
      dispatchChannelOutbound: (...args: unknown[]) => Promise<unknown>;
    },
    "dispatchChannelOutbound",
  );
  const origSendWebPush = pushService.sendWebPush;
  vi.spyOn(pushService, "sendWebPush").mockImplementation((...args) => {
    sendWebPushCalls++;
    return origSendWebPush(...args);
  });
  const origSendBriefingPush = pushService.sendBriefingPush;
  vi.spyOn(pushService, "sendBriefingPush").mockImplementation((...args) => {
    sendBriefingPushCalls++;
    return origSendBriefingPush(...args);
  });
  return {
    attachExisting: (hub: UserHub) => wrapModels(hub["models"]),
    snapshot: () => ({
      fetch: fetchSpy.mock.calls.length,
      model: modelCalls,
      exec: execCalls,
      startConv: startConvCalls,
      broadcast: broadcastSpy.mock.calls.length,
      push: pushSpy.mock.calls.length,
      outbound: outboundSpy.mock.calls.length,
      webPush: sendWebPushCalls,
      briefingPush: sendBriefingPushCalls,
    }),
  };
};

const attachSideEffectSpies = (hub: UserHub) => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  let modelCalls = 0;
  const models = hub["models"];
  const origStream = models.stream.bind(models);
  vi.spyOn(models, "stream").mockImplementation((...args: Parameters<typeof models.stream>) => {
    modelCalls++;
    return origStream(...args);
  });
  const origStreamSimple = models.streamSimple.bind(models);
  vi.spyOn(models, "streamSimple").mockImplementation(
    (...args: Parameters<typeof models.streamSimple>) => {
      modelCalls++;
      return origStreamSimple(...args);
    },
  );
  const origCompleteSimple = models.completeSimple.bind(models);
  vi.spyOn(models, "completeSimple").mockImplementation(
    (...args: Parameters<typeof models.completeSimple>) => {
      modelCalls++;
      return origCompleteSimple(...args);
    },
  );
  const origGetProvider = models.getProvider.bind(models);
  vi.spyOn(models, "getProvider").mockImplementation((id) => {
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

describe("memory import organize freeze consistency (#68 / STR-14)", () => {
  rawIt(
    "captures actual model calls in normal mode as a positive control for the observer",
    async () => {
      const hub = USER_HUB.get(USER_HUB.idFromName("str14-positive-control"));
      const key = "media/owner/imports/71111111-1111-4111-8111-111111111111.md";
      await MEDIA.put(key, "# 合成正向对照\n小满喜欢去植物园看蕨类。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(hub, async (instance, state) => {
        await instance.bootstrap();
        const note = await instance.importMemory({
          name: "positive-control.md",
          key,
          folder: "资料",
          text: "小满喜欢去植物园看蕨类。",
          warning: undefined,
        });
        const sideEffects = attachSideEffectSpies(instance);

        const task = await instance.organizeImport({
          name: "positive-control.md",
          path: note.path,
          imageKey: null,
          automatic: false,
        });
        await instance["waitUntilQuiescent"]();

        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(sideEffects().model).toBeGreaterThan(0);
        const taskRow = await getTaskRow(db, task.id);
        expect(taskRow).toMatchObject({
          source: "memory_import",
          memory_import_path: note.path,
          memory_import_attachment_refs_json: JSON.stringify([key]),
        });
        const run = await db.get<{ conversation_id: number | null; status: string }>(
          `SELECT conversation_id, status FROM task_runs WHERE task_id = ?`,
          task.id,
        );
        expect(run?.conversation_id).not.toBeNull();
        const conv = await instance["harness"].conversation(
          run!.conversation_id as ConversationId,
          BACKGROUND_CONTEXT,
        );
        const agent = await conv!.agent(BACKGROUND_CONTEXT);
        expect(agent.tools.map((t) => t.name).sort()).toEqual([...MEMORY_IMPORT_TOOL_NAMES].sort());
      });
    },
  );

  rawIt(
    "blocks direct DO organizeImport across sticky freeze, RECOVERY_MODE, and MAINTENANCE_MODE with zero writes, zero accumulation across repeated rejections, and zero side effects",
    async () => {
      const modes = [
        { name: "sticky", env: bindings, sticky: true },
        { name: "recovery", env: { ...bindings, RECOVERY_MODE: "true" } as Env, sticky: false },
        {
          name: "maintenance",
          env: { ...bindings, MAINTENANCE_MODE: "true" } as Env,
          sticky: false,
        },
      ];

      for (const mode of modes) {
        await reset();
        const stub = USER_HUB.get(USER_HUB.idFromName(`str14-block-${mode.name}`));
        const key = "media/owner/imports/72222222-2222-4222-8222-222222222222.md";
        await MEDIA.put(key, "# 冻结测试\n合成内容。", {
          httpMetadata: { contentType: "text/markdown" },
        });

        await runInDurableObject(stub, async (hub, state) => {
          await hub.bootstrap();
          const note = await hub.importMemory({
            name: `${mode.name}.md`,
            key,
            folder: "资料",
            text: "合成内容。",
            warning: undefined,
          });
          const db = new DurableObjectSqliteDatabase(state.storage);

          let target = hub;
          if (mode.sticky) {
            await hub.freezeRecovery(`str14_${mode.name}`);
          } else {
            target = new UserHub(state, mode.env);
            await target.bootstrap();
          }

          const before = await snapshotCounts(db);
          const beforeImport = await snapshotImportTaskCounts(db);
          const sideEffects = attachSideEffectSpies(target);

          for (let i = 0; i < 3; i++) {
            await expect(
              target.organizeImport({
                name: `${mode.name}.md`,
                path: note.path,
                imageKey: null,
                automatic: false,
              }),
            ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
          }

          expect(await snapshotCounts(db)).toEqual(before);
          expect(await snapshotImportTaskCounts(db)).toEqual(beforeImport);
          expect(await MEDIA.head(key)).not.toBeNull();
          expect(await target.memoryFile(note.path)).not.toBeNull();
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

  rawIt(
    "rejects organizeImport with zero writes and zero side effects when freeze activates while awaiting R2 head validation",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-race-media-head"));
      const key = "media/owner/imports/73333333-3333-4333-8333-333333333333.md";
      await MEDIA.put(key, "# 竞态测试\n异步冻结。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "race-head.md",
          key,
          folder: "资料",
          text: "异步冻结。",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);
        const before = await snapshotCounts(db);
        const sideEffects = attachSideEffectSpies(hub);

        const origHead = MEDIA.head.bind(MEDIA);
        const headEntered = createDeferred<void>();
        const releaseHead = createDeferred<void>();
        vi.spyOn(MEDIA, "head").mockImplementation(async (targetKey: string) => {
          if (targetKey === key) {
            headEntered.resolve();
            await releaseHead.promise;
          }
          return origHead(targetKey);
        });

        const organizePromise = hub.organizeImport({
          name: "race-head.md",
          path: note.path,
          imageKey: null,
          automatic: false,
        });
        await headEntered.promise;
        await hub.freezeRecovery("str14_freeze_mid_head");
        releaseHead.resolve();

        await expect(organizePromise).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        expect(await snapshotCounts(db)).toEqual(before);
        expect(sideEffects()).toEqual({
          fetch: 0,
          model: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
        });
      });
    },
  );

  rawIt(
    "maintains strict atomic ordering when organizeImport races concurrently with freezeRecovery",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-concurrent-race"));
      const key = "media/owner/imports/74444444-4444-4444-8444-444444444444.md";
      await MEDIA.put(key, "# 并发提交与冻结\n合成内容。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "concurrent.md",
          key,
          folder: "资料",
          text: "合成内容。",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);
        const before = await snapshotCounts(db);
        const sideEffects = attachSideEffectSpies(hub);

        const [organizeResult, freezeResult] = await Promise.allSettled([
          hub.organizeImport({
            name: "concurrent.md",
            path: note.path,
            imageKey: null,
            automatic: false,
          }),
          hub.freezeRecovery("str14_concurrent_freeze"),
        ]);

        expect(freezeResult.status).toBe("fulfilled");
        expect((await hub.getRecoveryStatus()).frozen).toBe(true);
        expect(await state.storage.getAlarm()).toBeNull();

        const after = await snapshotCounts(db);
        if (organizeResult.status === "rejected") {
          expect(organizeResult.reason).toMatchObject({ status: 503, code: "RECOVERY_MODE" });
          expect(after).toEqual(before);
          expect(sideEffects()).toEqual({
            fetch: 0,
            model: 0,
            broadcast: 0,
            push: 0,
            outbound: 0,
          });
        } else {
          // If commit ordered strictly before freeze, task + run + status card must all exist atomically.
          expect(after.tasks - before.tasks).toBe(1);
          expect(after.runs - before.runs).toBe(1);
          expect(after.outbox - before.outbox).toBe(1);
        }
      });
    },
  );

  rawIt(
    "does not create a conversation or invoke the model when freeze activates mid-executeScheduledRun",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-race-execute"));
      const key = "media/owner/imports/75555555-5555-4555-8555-555555555555.md";
      await MEDIA.put(key, "# 执行中冻结\n合成内容。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "mid-exec.md",
          key,
          folder: "资料",
          text: "合成内容。",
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

        const convBefore = (await snapshotCounts(db)).piConversations;
        const sideEffects = attachSideEffectSpies(hub);

        const origHead = MEDIA.head.bind(MEDIA);
        const headEntered = createDeferred<void>();
        const releaseHead = createDeferred<void>();
        vi.spyOn(MEDIA, "head").mockImplementation(async (targetKey: string) => {
          if (targetKey === key) {
            headEntered.resolve();
            await releaseHead.promise;
          }
          return origHead(targetKey);
        });

        const drainPromise = hub["drainTasks"]();
        await headEntered.promise;
        await hub.freezeRecovery("str14_freeze_mid_exec");
        releaseHead.resolve();
        await drainPromise;

        expect((await snapshotCounts(db)).piConversations).toBe(convBefore);
        expect((await getTaskRunRow(db, run.id))?.conversation_id).toBeNull();
        expect(sideEffects()).toEqual({
          fetch: 0,
          model: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
        });
      });
    },
  );

  rawIt(
    "preserves saved file without creating Task or Run when freeze activates between importMemory and organizeImport",
    async () => {
      const { importUpload } = await makeOwner();
      const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
      await runInDurableObject(hub, async (instance) => {
        await instance.bootstrap();
      });

      const origImportMemory = UserHub.prototype.importMemory;
      vi.spyOn(UserHub.prototype, "importMemory").mockImplementationOnce(async function (
        this: UserHub,
        input,
      ) {
        const saved = await origImportMemory.call(this, input);
        await this.freezeRecovery("str14_between_save_and_organize");
        return saved;
      });

      const res = await importUpload("saved-before-freeze.md", "# 保存后冻结\n合成内容。");
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        file: { path: string };
        r2_key: string;
        task_id?: string;
        warning?: string;
      };
      expect(body.task_id).toBeUndefined();
      expect(body.warning).toBeTruthy();
      expect(await MEDIA.head(body.r2_key)).not.toBeNull();

      await runInDurableObject(hub, async (instance, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(await instance.memoryFile(body.file.path)).not.toBeNull();
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect((await snapshotCounts(db)).outbox).toBe(0);
      });
    },
  );

  rawIt(
    "rejects organizeImport in the post-reconcile pre-unfreeze window without auto-retrying after restart and unfreeze, while executing a fresh owner request",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-post-reconcile-window"));
      const key = "media/owner/imports/76666666-6666-4666-8666-666666666666.md";
      await MEDIA.put(key, "# 对账后冻结窗口\n小满喜欢喝茶。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "post-reconcile.md",
          key,
          folder: "资料",
          text: "小满喜欢喝茶。",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);

        await hub.freezeRecovery("str14_post_reconcile");
        const rec = await hub.reconcileRecovery({ audit_reference: "str14-audit-1" });
        const afterReconcile = await snapshotCounts(db);
        const sideEffects = attachSideEffectSpies(hub);

        // Two rejected attempts during the post-reconcile / pre-unfreeze window.
        for (let i = 0; i < 2; i++) {
          await expect(
            hub.organizeImport({
              name: "post-reconcile.md",
              path: note.path,
              imageKey: null,
              automatic: false,
            }),
          ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        }

        expect(await snapshotCounts(db)).toEqual(afterReconcile);
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect(sideEffects()).toEqual({
          fetch: 0,
          model: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
        });

        // Cold restart before unfreeze: still frozen, no pending work, no inference.
        const restarted = new UserHub(state, bindings);
        await restarted.bootstrap();
        const restartedEffects = attachSideEffectSpies(restarted);
        expect((await restarted.getRecoveryStatus()).frozen).toBe(true);
        await restarted.alarm();
        await expect(restarted.tickScheduler()).rejects.toMatchObject({
          status: 503,
          code: "RECOVERY_MODE",
        });
        expect(await snapshotCounts(db)).toEqual(afterReconcile);
        expect(restartedEffects()).toEqual({
          fetch: 0,
          model: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
        });

        // Explicit unfreeze + tick must NOT auto-retry rejected requests.
        const unfrozen = await restarted.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: rec.reconciliation_id,
        });
        expect(unfrozen.frozen).toBe(false);
        await restarted.tickScheduler();
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect(restartedEffects().model).toBe(0);

        // A fresh owner-initiated organizeImport succeeds normally.
        const freshTask = await restarted.organizeImport({
          name: "post-reconcile.md",
          path: note.path,
          imageKey: null,
          automatic: false,
        });
        await restarted["waitUntilQuiescent"]();
        expect(restartedEffects().model).toBeGreaterThan(0);
        expect(await getTaskRow(db, freshTask.id)).toMatchObject({
          source: "memory_import",
          memory_import_path: note.path,
          memory_import_attachment_refs_json: JSON.stringify([key]),
        });
      });
    },
  );

  rawIt(
    "keeps legitimate recovery, verification, and reconcile operations executable with unchanged permissions while verifying external receipts and preserving saved files",
    async () => {
      const { api } = await makeOwner();
      const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
      const key = "media/owner/imports/77777777-7777-4777-8777-777777777777.md";
      await MEDIA.put(key, "# 恢复收据测试\n保存的文件必须保留。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      let savedPath = "";
      await runInDurableObject(hub, async (instance, state) => {
        await instance.bootstrap();
        const note = await instance.importMemory({
          name: "receipt-preserve.md",
          key,
          folder: "资料",
          text: "保存的文件必须保留。",
          warning: undefined,
        });
        savedPath = note.path;
        const db = new DurableObjectSqliteDatabase(state.storage);
        const now = Date.now();
        await db.run(
          `INSERT INTO outbox (id, target_channel, channel, turn_id, dispatch_status, created_at)
           VALUES ('out_str14_ok', 'chat:feishu', 'feishu', 't_ok', 'pending', ?),
                  ('out_str14_unk', 'chat:feishu', 'feishu', 't_unk', 'pending', ?)`,
          now,
          now,
        );
      });

      // Unauthenticated and wrong-origin recovery requests remain rejected.
      const unauth = await worker.fetch(
        new Request(`${origin}/api/settings/security/recovery`),
        bindings,
        createExecutionContext(),
      );
      expect(unauth.status).toBe(401);

      const wrongOrigin = await worker.fetch(
        new Request(`${origin}/api/settings/security/recovery/freeze`, {
          method: "POST",
          headers: { origin: "https://foreign.invalid", "content-type": "application/json" },
          body: JSON.stringify({ reason: "bad_origin" }),
        }),
        bindings,
        createExecutionContext(),
      );
      expect([401, 403]).toContain(wrongOrigin.status);

      expect(
        (await api("/api/settings/security/recovery/freeze", "POST", { reason: "str14_receipt" }))
          .status,
      ).toBe(200);
      const statusRes = await api("/api/settings/security/recovery", "GET");
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({ mode: "recovery", frozen: true });

      const recRes = await api("/api/settings/security/recovery/reconcile", "POST", {
        audit_reference: "str14-receipt-audit",
        completed_external_ops: [{ outbox_id: "out_str14_ok", channel: "feishu" }],
        unknown_outcome_ops: [{ outbox_id: "out_str14_unk" }],
      });
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as {
        reconciliation_id: string;
        settled_completed_external_ops: number;
        quarantined_unknown_outcomes: number;
      };
      expect(rec.settled_completed_external_ops).toBe(1);
      expect(rec.quarantined_unknown_outcomes).toBe(1);

      // Saved file remains readable while frozen.
      const fileRes = await api(`/api/memories/file?path=${encodeURIComponent(savedPath)}`, "GET");
      expect(fileRes.status).toBe(200);
      expect(await MEDIA.head(key)).not.toBeNull();

      // Wrong confirmation remains rejected.
      expect(
        (
          await api("/api/settings/security/recovery/unfreeze", "POST", {
            confirm_verified: false,
            reconciliation_id: rec.reconciliation_id,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await api("/api/settings/security/recovery/unfreeze", "POST", {
            confirm_verified: true,
            reconciliation_id: "00000000-0000-4000-8000-000000000000",
          })
        ).status,
      ).toBe(409);

      await runInDurableObject(hub, async (_instance, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(await getOutboundDelivery(db, "feishu", "out_str14_ok")).toMatchObject({
          delivery_status: "delivered",
        });
        expect(await getOutboundDelivery(db, "feishu", "out_str14_unk")).toMatchObject({
          delivery_status: "unknown_outcome",
          next_retry_at: null,
        });
      });
    },
  );

  rawIt(
    "rejects a stale in-flight organizeImport spanning a full freeze -> reconcile -> unfreeze cycle while preserving saved files and accepting a fresh owner request",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-cross-cycle-organize"));
      const key = "media/owner/imports/81111111-1111-4111-8111-111111111111.md";
      await MEDIA.put(key, "# 跨恢复周期旧请求\n小满喜欢去海边散步。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "cross-cycle.md",
          key,
          folder: "资料",
          text: "小满喜欢去海边散步。",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);

        const origHead = MEDIA.head.bind(MEDIA);
        const headEntered = createDeferred<void>();
        const releaseHead = createDeferred<void>();
        vi.spyOn(MEDIA, "head").mockImplementation(async (targetKey: string) => {
          if (targetKey === key) {
            headEntered.resolve();
            await releaseHead.promise;
          }
          return origHead(targetKey);
        });

        const observers = attachLifecycleObservers();
        observers.attachExisting(hub);

        // Start pre-freeze organizeImport and suspend before commit.
        const stalePromise = hub.organizeImport({
          name: "cross-cycle.md",
          path: note.path,
          imageKey: null,
          automatic: false,
        });
        await headEntered.promise;

        // Run a full recovery cycle: freeze -> reconcile -> unfreeze.
        await hub.freezeRecovery("str14_full_cycle_freeze");
        const rec = await hub.reconcileRecovery({ audit_reference: "str14-full-cycle-audit" });
        const unfrozen = await hub.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: rec.reconciliation_id,
        });
        expect(unfrozen.frozen).toBe(false);

        const beforeRelease = await snapshotCounts(db);
        const beforeEffects = observers.snapshot();

        // Release the stale pre-freeze continuation after unfreeze.
        releaseHead.resolve();
        await expect(stalePromise).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await hub["waitUntilQuiescent"]();

        expect(await snapshotCounts(db)).toEqual(beforeRelease);
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect(observers.snapshot()).toEqual(beforeEffects);
        expect(await MEDIA.head(key)).not.toBeNull();
        expect(await hub.memoryFile(note.path)).not.toBeNull();

        // A fresh owner request after unfreeze executes normally (positive control).
        const freshTask = await hub.organizeImport({
          name: "cross-cycle.md",
          path: note.path,
          imageKey: null,
          automatic: false,
        });
        await hub["waitUntilQuiescent"]();
        const afterFresh = observers.snapshot();
        expect(afterFresh.model).toBeGreaterThan(beforeEffects.model);
        expect(afterFresh.exec).toBeGreaterThan(beforeEffects.exec);
        expect(afterFresh.startConv).toBeGreaterThan(beforeEffects.startConv);
        expect(await getTaskRow(db, freshTask.id)).toMatchObject({
          source: "memory_import",
          memory_import_path: note.path,
          memory_import_attachment_refs_json: JSON.stringify([key]),
        });
      });
    },
  );

  rawIt(
    "does not start organizeImport after a full freeze -> reconcile -> unfreeze cycle occurs mid-HTTP POST /api/memories/import",
    async () => {
      const { importUpload } = await makeOwner();
      const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
      await runInDurableObject(hub, async (instance) => {
        await instance.bootstrap();
      });

      const origImportMemory = UserHub.prototype.importMemory;
      vi.spyOn(UserHub.prototype, "importMemory").mockImplementationOnce(async function (
        this: UserHub,
        input,
      ) {
        const saved = await origImportMemory.call(this, input);
        await this.freezeRecovery("str14_http_full_cycle");
        const rec = await this.reconcileRecovery({ audit_reference: "str14-http-cycle-audit" });
        const unfrozen = await this.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: rec.reconciliation_id,
        });
        expect(unfrozen.frozen).toBe(false);
        return saved;
      });

      const res = await importUpload("http-cross-cycle.md", "# HTTP 跨周期\n小满喜欢看云。");
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        file: { path: string };
        r2_key: string;
        task_id?: string;
        warning?: string;
      };
      expect(body.task_id).toBeUndefined();
      expect(body.warning).toBeTruthy();
      expect(await MEDIA.head(body.r2_key)).not.toBeNull();

      await runInDurableObject(hub, async (instance, state) => {
        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(await instance.memoryFile(body.file.path)).not.toBeNull();
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect((await snapshotCounts(db)).outbox).toBe(0);
      });
    },
  );

  rawIt(
    "prevents run-session association updates and stale resumption when freeze -> reconcile -> unfreeze spans startWorkerConversation",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-stale-worker-conv"));
      const key = "media/owner/imports/82222222-2222-4222-8222-222222222222.md";
      await MEDIA.put(key, "# 关联更新竞态\n合成内容。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "assoc-race.md",
          key,
          folder: "资料",
          text: "合成内容。",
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

        const origResolve = hub["resolveAgentConfig"].bind(hub);
        const resolveEntered = createDeferred<void>();
        const releaseResolve = createDeferred<void>();
        vi.spyOn(
          hub as unknown as { resolveAgentConfig: typeof origResolve },
          "resolveAgentConfig",
        ).mockImplementationOnce(async (...args) => {
          resolveEntered.resolve();
          await releaseResolve.promise;
          return origResolve(...args);
        });

        const observers = attachLifecycleObservers();
        observers.attachExisting(hub);
        const convBefore = (await snapshotCounts(db)).piConversations;

        const drainPromise = hub["drainTasks"]();
        await resolveEntered.promise;

        await hub.freezeRecovery("str14_freeze_mid_start_worker");
        const rec = await hub.reconcileRecovery({ audit_reference: "str14-worker-audit" });
        const unfrozen = await hub.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: rec.reconciliation_id,
        });
        expect(unfrozen.frozen).toBe(false);

        const effectsAfterUnfreeze = observers.snapshot();
        releaseResolve.resolve();
        await drainPromise;
        await hub["waitUntilQuiescent"]();

        expect((await snapshotCounts(db)).piConversations).toBe(convBefore);
        expect(await getTaskRunRow(db, run.id)).toMatchObject({
          status: "cancelled",
          conversation_id: null,
        });
        expect(observers.snapshot().model).toBe(effectsAfterUnfreeze.model);
        expect(observers.snapshot().outbound).toBe(effectsAfterUnfreeze.outbound);
        expect(observers.snapshot().broadcast).toBe(effectsAfterUnfreeze.broadcast);
        expect(observers.snapshot().push).toBe(effectsAfterUnfreeze.push);
      });
    },
  );

  rawIt(
    "suppresses post-commit broadcast follow-ups, markOutboxSent, drainTasks, and syncTaskParts when freeze activates during organizeImport broadcast",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-post-commit-freeze"));
      const key = "media/owner/imports/83333333-3333-4333-8333-333333333333.md";
      await MEDIA.put(key, "# 提交后冻结\n合成内容。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "post-commit.md",
          key,
          folder: "资料",
          text: "合成内容。",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);

        const drainSpy = vi.spyOn(
          hub as unknown as { drainTasks: () => Promise<unknown> },
          "drainTasks",
        );
        const syncPartsSpy = vi.spyOn(
          hub as unknown as { syncTaskParts: (id: string) => Promise<void> },
          "syncTaskParts",
        );
        vi.spyOn(
          hub as unknown as { broadcast: (frame: unknown) => Promise<boolean> },
          "broadcast",
        ).mockImplementationOnce(async () => {
          await hub.freezeRecovery("str14_freeze_mid_broadcast");
          return true;
        });

        const task = await hub.organizeImport({
          name: "post-commit.md",
          path: note.path,
          imageKey: null,
          automatic: false,
        });

        expect(drainSpy).not.toHaveBeenCalled();
        expect(syncPartsSpy).not.toHaveBeenCalled();
        expect(await state.storage.getAlarm()).toBeNull();

        const run = await db.get<{ status: string; conversation_id: number | null }>(
          `SELECT status, conversation_id FROM task_runs WHERE task_id = ?`,
          task.id,
        );
        expect(run).toMatchObject({ status: "queued", conversation_id: null });
        const outbox = await db.get<{ dispatch_status: string }>(
          `SELECT dispatch_status FROM outbox ORDER BY created_at DESC LIMIT 1`,
        );
        expect(outbox?.dispatch_status).toBe("pending");
      });
    },
  );

  rawIt("suppresses writes and notifications when handleRunFailure runs after freeze", async () => {
    const stub = USER_HUB.get(USER_HUB.idFromName("str14-handle-failure-frozen"));
    await runInDurableObject(stub, async (hub, state) => {
      await hub.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      const task = await createTaskRow(
        db,
        { kind: "one_off", title: "失败回调冻结", prompt: "合成", status: "running" },
        now,
      );
      const { run } = await enqueueTaskRunIdempotent(
        db,
        { taskId: task.id, sessionKind: "task", status: "queued", triggerType: "background_task" },
        now,
      );
      await db.run(
        `UPDATE task_runs SET status = 'running', conversation_id = 9999 WHERE id = ?`,
        run.id,
      );

      const observers = attachLifecycleObservers();
      observers.attachExisting(hub);
      await hub.freezeRecovery("str14_failure_handler_frozen");
      const before = await snapshotCounts(db);

      await hub["handleRunFailure"](9999, {
        reason: "error",
        detail: "upstream_error",
        taskId: 1 as never,
        first: 1 as never,
        inputs: [],
      } as never);

      expect(await snapshotCounts(db)).toEqual(before);
      expect((await getTaskRunRow(db, run.id))?.status).toBe("running");
      expect(observers.snapshot()).toEqual({
        fetch: 0,
        model: 0,
        exec: 0,
        startConv: 0,
        broadcast: 0,
        push: 0,
        outbound: 0,
        webPush: 0,
        briefingPush: 0,
      });
    });
  });

  rawIt(
    "observes zero inference, outbound, claims, and run-association updates from BEFORE freeze switch and BEFORE cold-start DO construction",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-pre-coldstart-observe"));
      const key = "media/owner/imports/84444444-4444-4444-8444-444444444444.md";
      await MEDIA.put(key, "# 冷启动观测\n小满喜欢看星星。", {
        httpMetadata: { contentType: "text/markdown" },
      });

      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const note = await hub.importMemory({
          name: "coldstart.md",
          key,
          folder: "资料",
          text: "小满喜欢看星星。",
          warning: undefined,
        });
        const db = new DurableObjectSqliteDatabase(state.storage);
        const now = Date.now();

        // Seed queued import run, queued normal one-off run, and due cron trigger.
        const importTask = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: "整理导入的记忆",
            prompt: `读取导入笔记 ${note.path}`,
            status: "queued",
            source: "memory_import",
            memoryImportPath: note.path,
            memoryImportAttachmentRefs: [key],
          },
          now,
        );
        const { run: importRun } = await enqueueTaskRunIdempotent(
          db,
          { taskId: importTask.id, triggerSource: "memory_import", triggerType: "background_task" },
          now,
        );
        const normalTask = await createTaskRow(
          db,
          { kind: "one_off", title: "普通任务", prompt: "普通执行", status: "queued" },
          now,
        );
        const { run: normalRun } = await enqueueTaskRunIdempotent(
          db,
          { taskId: normalTask.id, triggerSource: "user_request", triggerType: "background_task" },
          now,
        );
        const routineTask = await createTaskRow(
          db,
          { kind: "routine", title: "定时巡检", prompt: "巡检", crons: ["0 * * * *"] },
          now,
        );
        const trigger = await createTriggerRow(
          db,
          {
            taskId: routineTask.id,
            triggerKind: "cron",
            cronExpr: "0 * * * *",
            timezone: "UTC",
            nextFireAt: now - 60_000,
            enabled: true,
          },
          now,
        );

        // Mount observers BEFORE freeze switch and BEFORE cold-start DO construction.
        const observers = attachLifecycleObservers();
        observers.attachExisting(hub);

        await hub.freezeRecovery("str14_pre_coldstart_freeze");
        const beforeColdStart = await snapshotCounts(db);

        const coldExt = new UserHub(state, { ...bindings, RECOVERY_MODE: "true" });
        await coldExt.bootstrap();
        await coldExt.alarm();
        await expect(coldExt.tickScheduler()).rejects.toMatchObject({
          status: 503,
          code: "RECOVERY_MODE",
        });

        const coldSticky = new UserHub(state, bindings);
        await coldSticky.bootstrap();
        await coldSticky.alarm();
        await expect(coldSticky.tickScheduler()).rejects.toMatchObject({
          status: 503,
          code: "RECOVERY_MODE",
        });

        expect(await snapshotCounts(db)).toEqual(beforeColdStart);
        expect(await getTaskRunRow(db, importRun.id)).toMatchObject({
          status: "queued",
          conversation_id: null,
        });
        expect(await getTaskRunRow(db, normalRun.id)).toMatchObject({
          status: "queued",
          conversation_id: null,
        });
        expect((await getTriggerRow(db, trigger.id))?.next_fire_at).toBe(now - 60_000);
        expect(observers.snapshot()).toEqual({
          fetch: 0,
          model: 0,
          exec: 0,
          startConv: 0,
          broadcast: 0,
          push: 0,
          outbound: 0,
          webPush: 0,
          briefingPush: 0,
        });

        // Reconcile and unfreeze -> prior queued runs cancelled, fresh owner organize succeeds (positive control).
        const rec = await coldSticky.reconcileRecovery({
          audit_reference: "str14-coldstart-audit",
        });
        expect(
          (
            await coldSticky.unfreezeRecovery({
              confirm_verified: true,
              reconciliation_id: rec.reconciliation_id,
            })
          ).frozen,
        ).toBe(false);
        expect(await getTaskRunRow(db, importRun.id)).toMatchObject({
          status: "cancelled",
          conversation_id: null,
        });
        expect(await getTaskRunRow(db, normalRun.id)).toMatchObject({
          status: "cancelled",
          conversation_id: null,
        });

        const fresh = await coldSticky.organizeImport({
          name: "coldstart.md",
          path: note.path,
          imageKey: null,
          automatic: false,
        });
        await coldSticky["waitUntilQuiescent"]();
        expect(observers.snapshot().model).toBeGreaterThan(0);
        expect(observers.snapshot().exec).toBeGreaterThan(0);
        expect(observers.snapshot().startConv).toBeGreaterThan(0);
        expect((await getTaskRow(db, fresh.id))?.source).toBe("memory_import");
      });
    },
  );
});
