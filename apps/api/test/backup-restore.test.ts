import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { restoreBackupPoint } from "../src/services/recovery";

import { runBackup } from "../src/durable/backup-coordinator";

const bindings = env as unknown as Env;
const key = "moments/drill/sample.txt";

async function makePoint() {
  const files = new Map<string, Uint8Array>();
  const archive = {
    async put(path: string, data: Uint8Array) {
      files.set(path, data.slice());
    },
    async get(path: string) {
      const data = files.get(path);
      return data ? new Response(data) : null;
    },
  } as unknown as R2Bucket;
  const sourceMedia = {
    async get(path: string) {
      return path === key
        ? Object.assign(new Response("attachment"), { httpMetadata: { contentType: "text/plain" } })
        : null;
    },
  } as unknown as R2Bucket;
  const point = await runInDurableObject(getHub(bindings), async (_, state) => {
    const db = new DurableObjectSqliteDatabase(state.storage);
    await db.run(
      `INSERT INTO moments(id,content,happened_at,created_at,updated_at) VALUES ('m','journal reflection',1,1,1), ('deleted','discarded reflection',1,1,1)`,
    );
    await db.run(`UPDATE moments SET deleted_at=2 WHERE id='deleted'`);
    await db.run(
      `INSERT INTO moment_attachments(id,moment_id,kind,r2_key,filename,created_at) VALUES ('attachment','m','file',?,'sunrise.txt',1)`,
      key,
    );
    await db.run(
      `INSERT INTO memory_files(path,title,content_md,updated_at) VALUES ('/drill','Restored','memory reflection',1)`,
    );
    await db.run(
      `INSERT INTO app_config(key,value_json,updated_at) VALUES ('blob',?,1),('recovery_state','{"frozen":false}',1)`,
      new Uint8Array([0, 255, 128]),
    );
    await db.run(
      `INSERT INTO approvals(id,session_id,tool_name,status,execution_result_json,expires_at,created_at) VALUES ('old','main','tool','pending',NULL,99,1), ('completed','main','tool','approved','{"receipt":"ok"}',99,1)`,
    );
    await db.run(
      `INSERT INTO artifacts(id,title,type,share_epoch,created_at,updated_at) VALUES ('revoked','private','document',4,1,1)`,
    );
    return runBackup(
      db,
      { ...bindings, MEDIA: sourceMedia, BACKUP_BUCKET: archive },
      { kind: "manual" },
    );
  });
  const targetEnv = { ...bindings, BACKUP_BUCKET: archive, RECOVERY_MODE: "true" };
  return { files, id: point.id, targetEnv };
}

const freshTarget = async <T>(run: (db: DurableObjectSqliteDatabase) => Promise<T>) => {
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  return runInDurableObject(stub, async (_, state) => {
    await state.storage.deleteAll();
    return run(new DurableObjectSqliteDatabase(state.storage));
  });
};

it("restores a verified point into a fresh frozen target with searchable records, blob cells and checked media", async () => {
  const { id, targetEnv } = await makePoint();
  await freshTarget(async (db) => {
    const result = await restoreBackupPoint(db, targetEnv, id);
    expect(result).toMatchObject({ backupId: id, objects: 1 });
    expect(
      await db.get(`SELECT hex(value_json) AS bytes FROM app_config WHERE key='blob'`),
    ).toEqual({ bytes: "00FF80" });
    expect(await db.get(`SELECT key FROM app_config WHERE key='recovery_state'`)).toBeUndefined();
    expect(await db.all(`SELECT moment_id FROM moment_fts WHERE content LIKE '%sunrise%'`)).toEqual(
      [{ moment_id: "m" }],
    );
    expect(
      await db.get(`SELECT moment_id FROM moment_fts WHERE moment_id='deleted'`),
    ).toBeUndefined();
    expect(
      await db.get(`SELECT path FROM memory_fts WHERE content LIKE '%memory reflection%'`),
    ).toEqual({ path: "/drill" });
    expect(await db.get(`SELECT deleted_at FROM moments WHERE id='deleted'`)).toEqual({
      deleted_at: 2,
    });
    expect(await db.get(`SELECT status FROM approvals WHERE id='old'`)).toEqual({
      status: "pending",
    });
    expect(
      await db.get(`SELECT execution_result_json FROM approvals WHERE id='completed'`),
    ).toEqual({ execution_result_json: '{"receipt":"ok"}' });
    expect(await db.get(`SELECT share_epoch FROM artifacts WHERE id='revoked'`)).toEqual({
      share_epoch: 4,
    });
    expect(await db.all(`SELECT artifact_id FROM artifact_shares`)).toEqual([]);
    const media = await targetEnv.MEDIA.get(key);
    expect(await media?.text()).toBe("attachment");
    expect(media?.httpMetadata?.contentType).toBe("text/plain");
  });
});
beforeEach(async () => {
  await reset();
});

it("requires the external recovery freeze before opening a recovery point", async () => {
  await runInDurableObject(getHub(bindings), async (_, state) => {
    const db = new DurableObjectSqliteDatabase(state.storage);
    await expect(restoreBackupPoint(db, bindings, "missing")).rejects.toMatchObject({
      code: "RECOVERY_FREEZE_REQUIRED",
    });
  });
});

it("fails before target writes for a wrong key, a missing encrypted object or a shared bucket", async () => {
  const { id, targetEnv, files } = await makePoint();
  await freshTarget(async (db) => {
    await expect(
      restoreBackupPoint(
        db,
        { ...targetEnv, DATA_ENCRYPTION_KEY: "wrong-local-test-key-for-recovery-drill" },
        id,
      ),
    ).rejects.toMatchObject({ code: "SECRET_DECRYPT_FAILED" });
    await expect(
      restoreBackupPoint(db, { ...targetEnv, BACKUP_BUCKET: targetEnv.MEDIA }, id),
    ).rejects.toMatchObject({ code: "BACKUP_BUCKET_NOT_ISOLATED" });
    const object = [...files.keys()].find((path) => path.startsWith("objects/"))!;
    files.delete(object);
    await expect(restoreBackupPoint(db, targetEnv, id)).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
      message: "恢复点增量对象缺失",
    });
    expect(await db.all("SELECT name FROM sqlite_master WHERE type='table'")).toEqual([]);
    expect((await targetEnv.MEDIA.list()).objects).toEqual([]);
  });
});

it("refuses to overwrite a populated SQLite store or a populated target bucket", async () => {
  const { id, targetEnv } = await makePoint();
  await runInDurableObject(getHub(bindings), async (_, state) => {
    const db = new DurableObjectSqliteDatabase(state.storage);
    await expect(restoreBackupPoint(db, targetEnv, id)).rejects.toMatchObject({
      code: "RESTORE_TARGET_NOT_EMPTY",
    });
    expect(await db.get("SELECT content FROM moments WHERE id='m'")).toEqual({
      content: "journal reflection",
    });
    expect(await targetEnv.MEDIA.get(key)).toBeNull();
  });
  await targetEnv.MEDIA.put(key, "existing");
  await freshTarget(async (db) => {
    await expect(restoreBackupPoint(db, targetEnv, id)).rejects.toMatchObject({
      code: "RESTORE_TARGET_NOT_EMPTY",
    });
    expect(await (await targetEnv.MEDIA.get(key))?.text()).toBe("existing");
    expect(await db.all("SELECT name FROM sqlite_master WHERE type='table'")).toEqual([]);
  });
});

it("reserves a fresh target for only one restore and refuses to reuse it after a failed media readback", async () => {
  const { id, targetEnv } = await makePoint();
  const media = targetEnv.MEDIA;
  const corrupt = {
    ...targetEnv,
    MEDIA: {
      list: media.list.bind(media),
      put: media.put.bind(media),
      async get(path: string) {
        await media.put(path, "corruption", { httpMetadata: { contentType: "text/plain" } });
        return media.get(path);
      },
    } as unknown as R2Bucket,
  };
  await freshTarget(async (db) => {
    const results = await Promise.allSettled([
      restoreBackupPoint(db, corrupt, id),
      restoreBackupPoint(db, corrupt, id),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "rejected",
          reason: expect.objectContaining({ code: "RESTORE_MEDIA_VERIFICATION_FAILED" }),
        }),
        expect.objectContaining({
          status: "rejected",
          reason: expect.objectContaining({ code: "RESTORE_TARGET_NOT_EMPTY" }),
        }),
      ]),
    );
    expect(await db.get("SELECT name FROM sqlite_master WHERE name='moments'")).toBeUndefined();
    await media.delete(key);
    await expect(restoreBackupPoint(db, targetEnv, id)).rejects.toMatchObject({
      code: "RESTORE_TARGET_NOT_EMPTY",
    });
  });
});
