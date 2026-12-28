import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it as rawIt } from "vitest";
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

const bindings = env as unknown as Env;
const { USER_HUB, MEDIA } = bindings;
let activeDb: DurableObjectSqliteDatabase;

beforeEach(async () => {
  await reset();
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
