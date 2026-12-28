import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it as rawIt } from "vitest";
import {
  createTaskRow,
  enqueueTaskRunIdempotent,
  getTaskRow,
  getTaskRunRow,
  isMemoryImportBindingValid,
} from "../src/durable/repos/tasks";
import type { Env } from "../src/env";

const { USER_HUB } = env as unknown as Env;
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
