import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it as rawIt, vi } from "vitest";
import { ShiguangSessionMetaDoc } from "../src/agent/pi-extension";
import { MEMORY_IMPORT_TOOL_NAMES } from "../src/agent/profile";
import { emptyUsage } from "../src/agent/pi-providers";
import { getOutboundDelivery, appendOutboxMessage } from "../src/durable/repos/outbox";
import { getDiary } from "../src/durable/repos/daily";
import { upsertPushSubscription } from "../src/durable/repos/push";
import { setSetting } from "../src/durable/repos/settings";
import { getMemoryFile, writeMemoryFile } from "../src/durable/repos/memory";
import { dispatchOutboundMessage } from "../src/channels/outbound";
import { base64UrlEncode } from "../src/lib/crypto";
import {
  createTaskRow,
  enqueueTaskRunIdempotent,
  getTaskRow,
  getTaskRunRow,
  isMemoryImportBindingValid,
} from "../src/durable/repos/tasks";
import { createTriggerRow, getTriggerRow } from "../src/durable/repos/triggers";
import { recoverUnsubmittedMemoryImports } from "../src/domains/memory";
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
  rawIt("rejects a note edited to point to a different valid original", async () => {
    const stub = USER_HUB.get(USER_HUB.idFromName("import-source-replaced"));
    const original = "media/owner/imports/" + crypto.randomUUID() + ".md";
    const other = "media/owner/imports/" + crypto.randomUUID() + ".md";
    await MEDIA.put(original, "first");
    await MEDIA.put(other, "second");
    await runInDurableObject(stub, async (hub, state) => {
      const note = await hub.importMemory({
        name: "original.md",
        folder: "资料",
        text: "first",
        key: original,
        warning: undefined,
      });
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(
        "UPDATE memory_files SET content_md = REPLACE(content_md, ?, ?) WHERE path = ?",
        original,
        other,
        note.path,
      );
      await expect(
        hub.organizeImport({
          name: "original.md",
          path: note.path,
          imageKey: null,
          automatic: true,
        }),
      ).rejects.toThrow(/不匹配/);
    });
  });

  it("requeues only unsubmitted imports while the operating fence is active", async () => {
    const db = await newDb();
    const runs: string[] = [];
    for (const conversation of [null, 998, 999]) {
      const task = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "整理",
          prompt: "整理",
          source: "memory_import",
          status: "running",
        },
        100,
      );
      const { run } = await enqueueTaskRunIdempotent(
        db,
        { taskId: task.id, triggerSource: "memory_import", triggerType: "background_task" },
        101,
      );
      await db.run(
        "UPDATE task_runs SET status = 'running', conversation_id = ? WHERE id = ?",
        conversation,
        run.id,
      );
      runs.push(run.id);
    }
    const submitted = async (id: number, requestId: string) =>
      id === 999 && requestId === "task-run:" + runs[2];
    const states = () => Promise.all(runs.map((id) => getTaskRunRow(db, id)));
    await recoverUnsubmittedMemoryImports(db, submitted, async () => false, 102);
    expect((await states()).map((row) => row?.status)).toEqual(["running", "running", "running"]);
    await recoverUnsubmittedMemoryImports(db, submitted, async () => true, 103);
    expect(await states()).toMatchObject([
      { status: "queued", conversation_id: null },
      { status: "queued", conversation_id: null },
      { status: "running", conversation_id: 999 },
    ]);
  });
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

          const anonymous = await worker.fetch(
            new Request(`${origin}/api/memories/import`, { method: "POST" }),
            mode.env,
            createExecutionContext(),
          );
          expect(anonymous.status).toBe(401);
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

describe("memory import HTTP full lifecycle across recovery cycle (#68)", () => {
  rawIt("rejects an import spanning recovery during owner authentication", async () => {
    const { importUpload } = await makeOwner();
    const sessionVersion = UserHub.prototype.currentSessionVersion;
    const read = vi
      .spyOn(UserHub.prototype, "currentSessionVersion")
      .mockImplementationOnce(async function (this: UserHub) {
        const version = await sessionVersion.call(this);
        await this.freezeRecovery("import_auth");
        const rec = await this.reconcileRecovery({ audit_reference: "auth-cycle" });
        await this.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: rec.reconciliation_id,
        });
        return version;
      });
    const put = vi.spyOn(MEDIA, "put");
    const response = await importUpload("stale.md", "synthetic note");
    expect(read).toHaveBeenCalled();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "RECOVERY_MODE" } });
    expect(put).not.toHaveBeenCalled();
    await runInDurableObject(USER_HUB.get(USER_HUB.idFromName("owner")), async (hub, state) => {
      await hub["waitUntilQuiescent"]();
      expect(
        await snapshotImportTaskCounts(new DurableObjectSqliteDatabase(state.storage)),
      ).toEqual({ importTasks: 0, importRuns: 0 });
    });
    expect((await importUpload("fresh.md", "synthetic note")).status).toBe(201);
  });

  rawIt(
    "rejects an HTTP import when freeze -> reconcile -> unfreeze completes during async file parsing, while a fresh request after unfreeze succeeds",
    async () => {
      const { importUpload } = await makeOwner();
      const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
      await runInDurableObject(hub, async (instance) => {
        await instance.bootstrap();
      });

      const origArrayBuffer = File.prototype.arrayBuffer;
      const parseEntered = createDeferred<void>();
      const releaseParse = createDeferred<void>();
      const abSpy = vi.spyOn(File.prototype, "arrayBuffer").mockImplementationOnce(async function (
        this: File,
      ) {
        parseEntered.resolve();
        await releaseParse.promise;
        return origArrayBuffer.call(this);
      });

      const observers = attachLifecycleObservers();
      await runInDurableObject(hub, async (instance) => {
        observers.attachExisting(instance);
      });
      const r2Before = (await MEDIA.list({ prefix: "media/owner/imports/" })).objects.length;

      const staleRequest = importUpload(
        "stale-during-parse.md",
        "# 跨周期解析竞态\n不应上传或创建整理任务。",
      );
      await parseEntered.promise;

      await runInDurableObject(hub, async (instance) => {
        await instance.freezeRecovery("str14_parse_full_cycle");
        const rec = await instance.reconcileRecovery({
          audit_reference: "str14-parse-cycle-audit",
        });
        const unfrozen = await instance.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: rec.reconciliation_id,
        });
        expect(unfrozen.frozen).toBe(false);
      });

      const beforeReleaseEffects = observers.snapshot();
      let beforeReleaseCounts!: Awaited<ReturnType<typeof snapshotCounts>>;
      await runInDurableObject(hub, async (_instance, state) => {
        beforeReleaseCounts = await snapshotCounts(new DurableObjectSqliteDatabase(state.storage));
      });

      releaseParse.resolve();
      const staleRes = await staleRequest;
      expect(staleRes.status).toBe(503);
      expect(await staleRes.json()).toMatchObject({ error: { code: "RECOVERY_MODE" } });
      expect(abSpy).toHaveBeenCalledTimes(1);

      expect((await MEDIA.list({ prefix: "media/owner/imports/" })).objects.length).toBe(r2Before);
      await runInDurableObject(hub, async (instance, state) => {
        await instance["waitUntilQuiescent"]();
        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(await snapshotCounts(db)).toEqual(beforeReleaseCounts);
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect(observers.snapshot()).toEqual(beforeReleaseEffects);
      });

      // Positive control: a fresh owner HTTP request after unfreeze executes normally.
      const freshRes = await importUpload("fresh-after-parse-cycle.md", "# 新请求\n应该正常整理。");
      expect(freshRes.status).toBe(201);
      const freshBody = (await freshRes.json()) as {
        file: { path: string };
        r2_key: string;
        task_id?: string;
      };
      expect(freshBody.task_id).toBeTruthy();
      expect(await MEDIA.head(freshBody.r2_key)).not.toBeNull();
      await runInDurableObject(hub, async (instance, state) => {
        await instance["waitUntilQuiescent"]();
        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(await getTaskRow(db, freshBody.task_id!)).toMatchObject({
          source: "memory_import",
          memory_import_path: freshBody.file.path,
        });
        expect(observers.snapshot().model).toBeGreaterThan(beforeReleaseEffects.model);
      });
    },
  );

  rawIt(
    "rejects an HTTP import when freeze -> reconcile -> unfreeze completes after R2 upload and before importMemory commit, with zero tasks and a fresh request succeeding",
    async () => {
      const { importUpload } = await makeOwner();
      const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
      await runInDurableObject(hub, async (instance) => {
        await instance.bootstrap();
      });

      const origPut = MEDIA.put.bind(MEDIA);
      let uploadedKey = "";
      vi.spyOn(MEDIA, "put").mockImplementationOnce(async (key, value, options) => {
        uploadedKey = key;
        const putRes = await origPut(key, value, options);
        await runInDurableObject(hub, async (instance) => {
          await instance.freezeRecovery("str14_after_r2_put");
          const rec = await instance.reconcileRecovery({
            audit_reference: "str14-r2-put-cycle-audit",
          });
          const unfrozen = await instance.unfreezeRecovery({
            confirm_verified: true,
            reconciliation_id: rec.reconciliation_id,
          });
          expect(unfrozen.frozen).toBe(false);
        });
        return putRes;
      });

      const observers = attachLifecycleObservers();
      await runInDurableObject(hub, async (instance) => {
        observers.attachExisting(instance);
      });

      const staleRes = await importUpload("stale-after-put.md", "# 上传后跨周期\n不应提交。");
      expect(staleRes.status).toBe(503);
      expect(await staleRes.json()).toMatchObject({ error: { code: "RECOVERY_MODE" } });
      expect(uploadedKey).toBeTruthy();
      expect(await MEDIA.head(uploadedKey)).toBeNull();

      await runInDurableObject(hub, async (instance, state) => {
        await instance["waitUntilQuiescent"]();
        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect(observers.snapshot().model).toBe(0);
      });

      const freshRes = await importUpload("fresh-after-put-cycle.md", "# 恢复后新上传\n正常执行。");
      expect(freshRes.status).toBe(201);
      const freshBody = (await freshRes.json()) as { task_id?: string; r2_key: string };
      expect(freshBody.task_id).toBeTruthy();
      expect(await MEDIA.head(freshBody.r2_key)).not.toBeNull();
      await runInDurableObject(hub, async (instance) => {
        await instance["waitUntilQuiescent"]();
      });
    },
  );

  rawIt(
    "preserves already-saved files and blocks organize task creation when freeze -> reconcile -> unfreeze spans HTTP organizeImport, while a fresh request succeeds",
    async () => {
      const { importUpload } = await makeOwner();
      const hub = USER_HUB.get(USER_HUB.idFromName("owner"));
      await runInDurableObject(hub, async (instance) => {
        await instance.bootstrap();
      });

      const origOrganize = UserHub.prototype.organizeImport;
      vi.spyOn(UserHub.prototype, "organizeImport").mockImplementationOnce(async function (
        this: UserHub,
        input,
      ) {
        await this.freezeRecovery("str14_http_in_organize");
        const rec = await this.reconcileRecovery({
          audit_reference: "str14-http-in-organize-audit",
        });
        const unfrozen = await this.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: rec.reconciliation_id,
        });
        expect(unfrozen.frozen).toBe(false);
        return origOrganize.call(this, input);
      });

      const observers = attachLifecycleObservers();
      await runInDurableObject(hub, async (instance) => {
        observers.attachExisting(instance);
      });

      const staleRes = await importUpload("stale-in-organize.md", "# 整理中跨周期\n保留原件。");
      expect(staleRes.status).toBe(201);
      const staleBody = (await staleRes.json()) as {
        file: { path: string };
        r2_key: string;
        task_id?: string;
        warning?: string;
      };
      expect(staleBody.task_id).toBeUndefined();
      expect(staleBody.warning).toBeTruthy();
      expect(await MEDIA.head(staleBody.r2_key)).not.toBeNull();

      await runInDurableObject(hub, async (instance, state) => {
        await instance["waitUntilQuiescent"]();
        const db = new DurableObjectSqliteDatabase(state.storage);
        expect(await instance.memoryFile(staleBody.file.path)).not.toBeNull();
        expect(await snapshotImportTaskCounts(db)).toEqual({ importTasks: 0, importRuns: 0 });
        expect(observers.snapshot().model).toBe(0);
      });

      // Fresh owner request after unfreeze creates and runs its organize task normally.
      const freshRes = await importUpload("fresh-after-org-cycle.md", "# 恢复后新请求\n正常整理。");
      expect(freshRes.status).toBe(201);
      const freshBody = (await freshRes.json()) as { task_id?: string; r2_key: string };
      expect(freshBody.task_id).toBeTruthy();
      await runInDurableObject(hub, async (instance) => {
        await instance["waitUntilQuiescent"]();
      });
      expect(observers.snapshot().model).toBeGreaterThan(0);
    },
  );
});

describe("shared-path freeze regressions: scheduled diary & manual dreaming (#68)", () => {
  rawIt.each(["resolve", "reply", "failure"] as const)(
    "fences scheduled diary dispatch and accounting across delayed %s",
    async (phase) => {
      const stub = USER_HUB.get(USER_HUB.idFromName(`diary-${phase}`));
      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const host = hub["guard"]["host"];
        const model = await hub["requireModel"]();
        vi.spyOn(
          hub as unknown as { requireModel: () => Promise<typeof model> },
          "requireModel",
        ).mockResolvedValue({ ...model, isMock: false });
        // 只替换最终模型调用，保留真实的配置读取、调度、用量与轨迹记录。
        const reply = {
          role: "assistant",
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ title: "日记", content_md: "合成正文" }),
            },
          ],
          api: "test",
          provider: "test",
          model: "test",
          stopReason: "stop",
          usage: emptyUsage(),
          timestamp: Date.now(),
        } as const;
        const complete = vi
          .spyOn(host, "complete")
          .mockResolvedValue({ ...reply, content: [...reply.content] });
        await hub.generateDiary("2026-01-01");
        expect(complete).toHaveBeenCalledTimes(1);
        const entered = createDeferred();
        const release = createDeferred();
        if (phase === "resolve") {
          const resolve = host.resolveModel!.bind(host);
          vi.spyOn(host, "resolveModel").mockImplementationOnce(async () => {
            const snapshot = await resolve();
            entered.resolve();
            await release.promise;
            return snapshot;
          });
        } else {
          complete.mockImplementationOnce(async () => {
            entered.resolve();
            await release.promise;
            if (phase === "failure") throw new Error("delayed failure");
            return { ...reply, content: [...reply.content] };
          });
        }
        await enqueueTaskRunIdempotent(
          db,
          {
            taskId: "sys_companion_diary",
            sessionKind: "task",
            status: "queued",
            triggerType: "background_task",
          },
          Date.now(),
        );
        const pending = hub["drainTasks"]();
        await entered.promise;
        await hub.freezeRecovery("diary-guard");
        const before = await snapshotCounts(db);
        const diaries = await hub.listDiaries();
        release.resolve();
        await pending;
        expect(complete).toHaveBeenCalledTimes(phase === "resolve" ? 1 : 2);
        expect(await snapshotCounts(db)).toEqual(before);
        expect(await hub.listDiaries()).toEqual(diaries);
      });
    },
  );

  rawIt("returns the committed Dreaming run when freeze stops dispatch after linking", async () => {
    const stub = USER_HUB.get(USER_HUB.idFromName("dream-committed"));
    await runInDurableObject(stub, async (hub, state) => {
      await hub.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const entered = createDeferred<string>();
      const release = createDeferred();
      const check = hub["isFenceActiveInTx"].bind(hub);
      const target = hub as unknown as { isFenceActiveInTx: typeof check };
      let held = false;
      vi.spyOn(target, "isFenceActiveInTx").mockImplementation(async (...args) => {
        if (!held && args[0] === hub["db"]) {
          const row = await db.get<{ id: string }>(
            "SELECT id FROM task_runs WHERE session_kind='dreaming' AND trigger_source='manual' AND conversation_id IS NOT NULL",
          );
          if (row) {
            held = true;
            entered.resolve(row.id);
            await release.promise;
          }
        }
        return check(...args);
      });
      const pending = hub.triggerDreaming({ prompt: "合成整理" }).catch((error: unknown) => error);
      const runId = await entered.promise;
      const freeze = hub.freezeRecovery("after-commit");
      expect((await hub.getRecoveryStatus()).frozen).toBe(true);
      release.resolve();
      await freeze;
      await expect(pending).resolves.toEqual({ accepted: true, run_id: runId });
      const rec = await hub.reconcileRecovery({ audit_reference: "after-commit" });
      await hub.unfreezeRecovery({
        confirm_verified: true,
        reconciliation_id: rec.reconciliation_id,
      });
      await hub.tickScheduler();
      await hub["waitUntilQuiescent"]();
      expect((await getTaskRunRow(db, runId))?.status).toBe("cancelled");
    });
  });

  rawIt(
    "writes diary in normal mode, and skips persistence with zero new writes when freeze activates during scheduled diary generation",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-scheduled-diary"));
      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const now = Date.now();
        const normalDate = "2026-12-20";

        // Positive control: normal mode generates and persists a diary.
        const normalDiary = await hub.generateDiary(normalDate);
        expect(normalDiary.diary.date).toBe(normalDate);
        expect(await getDiary(db, normalDate)).not.toBeNull();

        // Seed a queued companion diary scheduled run.
        const diaryTask = await getTaskRow(db, "sys_companion_diary");
        expect(diaryTask).not.toBeNull();
        const { run } = await enqueueTaskRunIdempotent(
          db,
          {
            taskId: "sys_companion_diary",
            sessionKind: "task",
            status: "queued",
            triggerType: "routine_schedule",
            triggerSource: "routine_schedule",
          },
          now,
        );
        const fence = await hub["captureOperatingFence"]();
        const genEntered = createDeferred<void>();
        const releaseGen = createDeferred<void>();

        vi.spyOn(hub["guard"], "text").mockImplementationOnce(async () => {
          genEntered.resolve();
          await releaseGen.promise;
          return JSON.stringify({
            title: "冻结期间不应写入",
            content_md: "这段正文绝不应落库。",
          });
        });
        // Force non-mock generation path so the delayed guard.text call runs.
        const origRequireModel = hub["requireModel"].bind(hub);
        vi.spyOn(
          hub as unknown as { requireModel: typeof origRequireModel },
          "requireModel",
        ).mockResolvedValueOnce({
          ...(await origRequireModel()),
          isMock: false,
        });

        const diaryBeforeCount = Number(
          (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM companion_diaries`))?.n ?? 0,
        );
        const runPromise = hub["runScheduledDiary"](run, diaryTask!, now + 86_400_000, fence);
        await genEntered.promise;
        await hub.freezeRecovery("str14_freeze_during_diary");
        const countsAfterFreeze = await snapshotCounts(db);
        releaseGen.resolve();
        await runPromise;

        const diaryAfterCount = Number(
          (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM companion_diaries`))?.n ?? 0,
        );
        expect(diaryAfterCount).toBe(diaryBeforeCount);
        expect(await snapshotCounts(db)).toEqual(countsAfterFreeze);
        expect((await getTaskRunRow(db, run.id))?.status).toBe("queued");
      });
    },
  );

  rawIt(
    "persists a run record when manual dreaming is accepted in normal mode, and rejects without accepted/phantom run when frozen mid-flight",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-manual-dreaming"));
      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);

        // Positive control: normal manual dreaming returns accepted AND persists its task_run.
        const accepted = await hub.triggerDreaming({ prompt: "合成正向 Dreaming" });
        expect(accepted.accepted).toBe(true);
        expect(accepted.run_id).toBeTruthy();
        expect(await getTaskRunRow(db, accepted.run_id)).not.toBeNull();
        await hub["waitUntilQuiescent"]();

        // Race: freeze activates while manual dreaming is resolving its config before persisting the run.
        const runsBeforeRace = Number(
          (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM task_runs`))?.n ?? 0,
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

        const dreamingPromise = hub.triggerDreaming({ prompt: "冻结中 Dreaming" });
        await resolveEntered.promise;
        await hub.freezeRecovery("str14_freeze_during_manual_dreaming");
        releaseResolve.resolve();

        await expect(dreamingPromise).rejects.toMatchObject({
          status: 503,
          code: "RECOVERY_MODE",
        });
        const runsAfterRace = Number(
          (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM task_runs`))?.n ?? 0,
        );
        expect(runsAfterRace).toBe(runsBeforeRace);

        // Also reject cleanly when already frozen (never returning accepted with empty run_id).
        await expect(hub.triggerDreaming({ prompt: "已冻结 Dreaming" })).rejects.toMatchObject({
          status: 503,
          code: "RECOVERY_MODE",
        });
        expect(
          Number((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM task_runs`))?.n ?? 0),
        ).toBe(runsBeforeRace);
      });
    },
  );
});

describe("final-write & actual-send freeze boundaries (#68)", () => {
  rawIt("rejects an in-flight memory write after a complete recovery cycle", async () => {
    const stub = USER_HUB.get(USER_HUB.idFromName("memory-cycle"));
    await runInDurableObject(stub, async (hub) => {
      await hub.bootstrap();
      const host = hub["createHost"]();
      const file = { path: "notes/cycle.md", actor: "agent" as const, sourceRunId: "review" };
      expect(await host.writeMemoryFile({ ...file, contentMd: "original" })).toMatchObject({
        status: "written",
      });
      const before = await host.peekMemoryFile(file.path);
      const entered = createDeferred();
      const release = createDeferred();
      const guarded = hub["runIfFenceActive"].bind(hub);
      vi.spyOn(
        hub as unknown as { runIfFenceActive: typeof guarded },
        "runIfFenceActive",
      ).mockImplementationOnce(async (fence, write) => {
        entered.resolve();
        await release.promise;
        return guarded(fence, write);
      });
      const pending = host.writeMemoryFile({
        ...file,
        contentMd: "stale",
        expectedVersion: before!.version,
      });
      await entered.promise;
      await hub.freezeRecovery("memory-cycle");
      const rec = await hub.reconcileRecovery({ audit_reference: "memory-cycle" });
      await hub.unfreezeRecovery({
        confirm_verified: true,
        reconciliation_id: rec.reconciliation_id,
      });
      release.resolve();
      await expect(pending).rejects.toMatchObject({ code: "RECOVERY_MODE" });
      expect(await host.peekMemoryFile(file.path)).toEqual(before);
    });
  });

  const createVapidPair = async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const rawPub = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
    const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
    return {
      publicKey: base64UrlEncode(rawPub),
      privateKey: jwk.d!,
      subject: "mailto:owner@example.test",
    };
  };

  const createPushSubKeys = async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const rawPub = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
    return {
      p256dh: base64UrlEncode(rawPub),
      auth: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
    };
  };

  rawIt(
    "blocks memory tool final writes (content, version, references) after freeze while allowing them in normal mode",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-memory-tool-fence"));
      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const host = hub["createHost"]();

        // Positive control: normal mode writes content/version and records references.
        const normalWrite = await host.writeMemoryFile({
          path: "notes/fence-check.md",
          contentMd: "# 正常写入\n原始内容",
          actor: "agent",
          sourceRunId: "run_normal",
        });
        expect(normalWrite).toMatchObject({ status: "written", version: 1 });
        expect(await host.readMemoryFile("notes/fence-check.md", "run_normal")).not.toBeNull();
        expect(
          Number(
            (
              await db.get<{ n: number }>(
                `SELECT COUNT(*) AS n FROM memory_references WHERE file_path = 'notes/fence-check.md'`,
              )
            )?.n ?? 0,
          ),
        ).toBe(1);

        // Freeze and verify content/version/references/delete have zero mutations.
        await hub.freezeRecovery("str14_memory_tool_frozen");
        const beforeFile = await getMemoryFile(db, "notes/fence-check.md");
        const refsBefore = Number(
          (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM memory_references`))?.n ?? 0,
        );
        const revsBefore = Number(
          (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM memory_revisions`))?.n ?? 0,
        );

        await expect(
          host.writeMemoryFile({
            path: "notes/fence-check.md",
            contentMd: "# 冻结后写入\n应被拦截",
            expectedVersion: 1,
            actor: "agent",
            sourceRunId: "run_frozen",
          }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await expect(
          host.deleteMemoryFile({
            path: "notes/fence-check.md",
            expectedVersion: 1,
            actor: "agent",
            sourceRunId: "run_frozen",
          }),
        ).rejects.toMatchObject({ status: 503, code: "RECOVERY_MODE" });
        await host.readMemoryFile("notes/fence-check.md", "run_frozen_read");
        await host.getSystemMemory("run_frozen_sys");

        const afterFile = await getMemoryFile(db, "notes/fence-check.md");
        expect(afterFile?.content_md).toBe(beforeFile?.content_md);
        expect(afterFile?.version).toBe(beforeFile?.version);
        expect(
          Number(
            (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM memory_references`))?.n ?? 0,
          ),
        ).toBe(refsBefore);
        expect(
          Number(
            (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM memory_revisions`))?.n ?? 0,
          ),
        ).toBe(revsBefore);
      });
    },
  );

  rawIt(
    "blocks single outbound HTTP send on freeze (including delayed token return) while normal mode sends cleanly",
    async () => {
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-single-outbound-fence"));
      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const now = Date.now();

        let tokenCalls = 0;
        let sendCalls = 0;
        const tokenEntered = createDeferred<void>();
        const releaseToken = createDeferred<void>();
        let holdNextToken = false;

        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes("open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal")) {
            tokenCalls++;
            if (holdNextToken) {
              tokenEntered.resolve();
              await releaseToken.promise;
            }
            return new Response(
              JSON.stringify({ code: 0, tenant_access_token: `tok_${tokenCalls}`, expire: 7200 }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.includes("open.feishu.cn/open-apis/im/v1/messages")) {
            sendCalls++;
            return new Response(JSON.stringify({ code: 0, data: { message_id: "om_fence_1" } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const normalFence = await hub["captureOperatingFence"]();
        const normalMsg = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: [{ type: "text", text: "正常单条出站" }],
            lineage: {
              turn_id: "turn_out_norm",
              trigger_type: "user_message",
              trigger_source: "feishu_dm",
              origin_message_id: null,
              source_channel: "feishu",
              is_final: true,
            },
            notified: true,
            runAnswerId: "fence:out:normal",
          },
          now,
        );
        const normalRec = await dispatchOutboundMessage(
          {
            ...hub["outboundDeps"](normalFence),
            feishuSecrets: {
              enabled: true,
              appId: "cli_fence",
              appSecret: "sec_fence_123",
              verificationToken: undefined,
              encryptKey: undefined,
              allowedOpenId: "ou_fence_owner",
            },
            dryRun: false,
          },
          "feishu",
          normalMsg,
        );
        expect(normalRec.delivery_status).toBe("delivered");
        expect(sendCalls).toBe(1);

        // Delayed auth token return spans freeze activation -> actual /im/v1/messages send must be blocked.
        const frozenMsg = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:feishu",
            channel: "feishu",
            parts: [{ type: "text", text: "冻结单条出站" }],
            lineage: {
              turn_id: "turn_out_frozen",
              trigger_type: "user_message",
              trigger_source: "feishu_dm",
              origin_message_id: null,
              source_channel: "feishu",
              is_final: true,
            },
            notified: true,
            runAnswerId: "fence:out:frozen",
          },
          now + 10,
        );

        const fence = await hub["captureOperatingFence"]();
        holdNextToken = true;
        const dispatchPromise = dispatchOutboundMessage(
          {
            ...hub["outboundDeps"](fence),
            feishuSecrets: {
              enabled: true,
              appId: "cli_fence_2",
              appSecret: "sec_fence_456",
              verificationToken: undefined,
              encryptKey: undefined,
              allowedOpenId: "ou_fence_owner",
            },
            dryRun: false,
          },
          "feishu",
          frozenMsg,
        );
        await tokenEntered.promise;
        await hub.freezeRecovery("str14_freeze_before_feishu_send");
        releaseToken.resolve();

        await expect(dispatchPromise).rejects.toMatchObject({
          status: 503,
          code: "RECOVERY_MODE",
        });
        expect(sendCalls).toBe(1);
        expect(await getOutboundDelivery(db, "feishu", frozenMsg.id)).toMatchObject({
          delivery_status: "unknown_outcome",
          last_error_code: "IN_FLIGHT",
        });
      });
    },
  );

  rawIt(
    "blocks offline Web Push final send on freeze (including delayed payload encryption) while normal mode sends cleanly",
    async () => {
      const vapid = await createVapidPair();
      const pushEnv: Env = {
        ...bindings,
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: vapid.subject,
        DISABLE_OUTBOUND_DELIVERY: undefined,
      };
      const stub = USER_HUB.get(USER_HUB.idFromName("str14-web-push-fence"));
      await runInDurableObject(stub, async (_baseHub, state) => {
        const hub = new UserHub(state, pushEnv);
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        await setSetting(
          db,
          "notification_prefs",
          JSON.stringify({
            enabled: true,
            categories: { approval: true, briefing: true, proactive: true },
          }),
          Date.now(),
        );
        await upsertPushSubscription(
          db,
          {
            endpoint: "https://push.example.test/sub/1",
            keys: await createPushSubKeys(),
            user_agent: "vitest",
          },
          Date.now(),
        );

        let pushCalls = 0;
        const holdPush = createDeferred<void>();
        const encryptEntered = createDeferred<void>();
        let holdNextEncrypt = false;
        const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
        const encSpy = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
          if (holdNextEncrypt) {
            holdNextEncrypt = false;
            encryptEntered.resolve();
            await holdPush.promise;
          }
          return origEncrypt(...args);
        });
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url === "https://push.example.test/sub/1") {
            pushCalls++;
            return new Response(null, { status: 201 });
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const msg = await appendOutboxMessage(
          db,
          {
            targetChannel: "chat:web",
            channel: "web",
            parts: [{ type: "text", text: "测试离线推送" }],
            lineage: {
              turn_id: "turn_push",
              trigger_type: "background_task",
              trigger_source: "task:t_push",
              origin_message_id: null,
              source_channel: "web",
              is_final: true,
            },
            notified: true,
            runAnswerId: "fence:push:1",
          },
          Date.now(),
        );

        const withStepTimeout = <T>(label: string, promise: Promise<T>) =>
          Promise.race([
            promise,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`Timeout at step: ${label}`)), 3000),
            ),
          ]);

        // Positive control: normal mode sends Web Push.
        await withStepTimeout("normal pushOffline", hub["pushOffline"](msg));
        expect(pushCalls).toBe(1);

        // Delayed encryption return spans freeze -> final fetchPush must NOT execute.
        holdNextEncrypt = true;
        const frozenPushPromise = hub["pushOffline"](msg);
        await withStepTimeout("encryptEntered", encryptEntered.promise);
        expect(encSpy).toHaveBeenCalled();
        await withStepTimeout("freezeRecovery", hub.freezeRecovery("str14_freeze_mid_web_push"));
        holdPush.resolve();
        await withStepTimeout("frozenPushPromise", frozenPushPromise);

        expect(pushCalls).toBe(1);
      });
    },
    15_000,
  );
});
