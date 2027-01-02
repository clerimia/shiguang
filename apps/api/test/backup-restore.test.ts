import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  SqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createExecutionContext, env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  decryptBackupPoint,
  getBackupStatus,
  runBackup,
  verifyBackupPoint,
  type BackupManifest,
  type BackupManifestObject,
} from "../src/durable/backup-coordinator";
import { getConfigRow, setConfig } from "../src/durable/repos/settings";
import {
  CURRENT_BUSINESS_SCHEMA_VERSION,
  readBusinessSchemaVersion,
  readRuntimeSchemaVersion,
} from "../src/durable/migrations";
import {
  createTaskRunRow,
  createTaskRow,
  enqueueTaskRunIdempotent,
} from "../src/durable/repos/tasks";
import { initializeSchema } from "../src/durable/schema";
import { getHub, restoreBackupPoint, UserHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import worker from "../src/index";
import { base64UrlEncode } from "../src/lib/crypto";
import { encryptSecret, sha256Hex } from "../src/lib/secrets";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import {
  collectMediaKeysFromTables,
  computeCanonicalChecksum,
  encryptBackupBytes,
  exportConsistentSqliteSnapshot,
} from "../src/services/backup";

const backupConfig = { getConfigRow, setConfig };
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
    await db.run(`INSERT INTO artifact_revisions(id,artifact_id,version,title,type,mime_type,content_text,created_at)
      VALUES ('revision','revoked',1,'private','document','text/plain','old text',1)`);
    await db.run(`INSERT INTO artifact_shares(artifact_id,version,token_hash,binding_id,updated_at)
      VALUES ('revoked',1,'old-public-hash','old-binding',1)`);
    await db.run(`INSERT INTO outbox(id,target_channel,channel,turn_id,created_at) VALUES
      ('done','chat:feishu','feishu','turn1',1), ('unknown','chat:feishu','web','turn2',1)`);
    return runBackup(
      backupConfig,
      db,
      { ...bindings, MEDIA: sourceMedia, BACKUP_BUCKET: archive },
      { kind: "manual" },
    );
  });
  const targetEnv = { ...bindings, BACKUP_BUCKET: archive, RECOVERY_MODE: "true" };
  return { files, id: point.id, targetEnv, sourceMedia };
}

const freshTarget = async <T>(
  run: (db: DurableObjectSqliteDatabase, state: DurableObjectState) => Promise<T>,
) => {
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  return runInDurableObject(stub, async (_, state) => {
    await state.storage.deleteAll();
    return run(new DurableObjectSqliteDatabase(state.storage), state);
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
    expect(await db.all(`SELECT artifact_id FROM artifact_shares`)).toEqual([
      { artifact_id: "revoked" },
    ]);
    const media = await targetEnv.MEDIA.get(key);
    expect(await media?.text()).toBe("attachment");
    expect(media?.httpMetadata?.contentType).toBe("text/plain");
  });
});
beforeEach(async () => {
  await reset();
});

it("reconciles an independently restored point against later receipts before the owner can release it", async () => {
  const { id, targetEnv } = await makePoint();
  await freshTarget(async (db, state) => {
    await restoreBackupPoint(db, targetEnv, id);
    const restored = new UserHub(state, targetEnv);
    await restored.alarm();
    expect(await restored.resolveArtifactShare("old-public-hash")).toBeNull();
    const result = await restored.reconcileRecovery({
      audit_reference: "external-drill",
      deleted_moment_ids: ["m"],
      revoked_artifact_ids: ["revoked"],
      completed_external_ops: [{ outbox_id: "done", channel: "feishu" }],
      unknown_outcome_ops: [{ outbox_id: "unknown" }],
    });
    expect(result).toMatchObject({
      reapplied_deleted_moments: 1,
      reapplied_revoked_shares: 1,
      settled_completed_external_ops: 1,
      quarantined_unknown_outcomes: 1,
      quarantined_pending_approvals: 1,
      verified_r2_objects: 1,
      missing_r2_objects: 0,
    });
    const released = new UserHub(state, bindings);
    expect(await released.getRecoveryStatus()).toMatchObject({ frozen: true, external: false });
    await released.unfreezeRecovery({
      confirm_verified: true,
      reconciliation_id: result.reconciliation_id,
    });
    await released.alarm();
    expect(await released.resolveArtifactShare("old-public-hash")).toBeNull();
    expect(await released.getMoment("m")).toBeNull();
    expect(await released.dispatchPendingOutbound()).toEqual([]);
    expect(await db.get("SELECT count(*) AS active FROM task_triggers WHERE enabled = 1")).toEqual({
      active: 0,
    });
    expect(
      await db.get("SELECT count(*) AS active FROM tasks WHERE schedule_status = 'active'"),
    ).toEqual({ active: 0 });
    expect(await db.get("SELECT status FROM approvals WHERE id='old'")).toEqual({
      status: "expired",
    });
    expect(
      await db.get("SELECT execution_result_json FROM approvals WHERE id='completed'"),
    ).toEqual({ execution_result_json: '{"receipt":"ok"}' });
  });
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

it("keeps both concurrent backup points readable when the first object upload stalls", async () => {
  const { sourceMedia } = await makePoint();
  await runInDurableObject(getHub(bindings), async (_, state) => {
    const db = new DurableObjectSqliteDatabase(state.storage);
    const bucket = bindings.MEDIA;
    let second: ReturnType<typeof runBackup> | undefined;
    let writes = 0;
    const archive = {
      get: bucket.get.bind(bucket),
      async put(path: string, data: Uint8Array) {
        if (path.startsWith("objects/")) {
          writes++;
          if (!second) {
            second = runBackup(backupConfig, db, source, {
              kind: "daily",
              now: () => Date.parse("2026-12-29T02:00:00Z"),
            });
            // A queued writer cannot finish until the first upload is released.
            await Promise.race([second, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
          }
        }
        return bucket.put(path, data);
      },
    } as unknown as R2Bucket;
    const source = { ...bindings, MEDIA: sourceMedia, BACKUP_BUCKET: archive };
    const first = await runBackup(backupConfig, db, source, {
      kind: "daily",
      now: () => Date.parse("2026-12-28T02:00:00Z"),
    });
    const next = await second!;
    expect(first.id).not.toEqual(next.id);
    const retained = (await getBackupStatus(backupConfig, db, source)).points;
    for (const point of [first, next]) {
      expect(retained.map((p) => p.id)).toContain(point.id);
      const restored = await decryptBackupPoint(archive, source, point.id);
      expect(new TextDecoder().decode(restored.objects.get(key))).toBe("attachment");
    }
    expect(writes).toBe(1);
  });
});

it("allows the next queued backup to proceed after an earlier upload fails", async () => {
  const { sourceMedia, targetEnv } = await makePoint();
  await runInDurableObject(getHub(bindings), async (_, state) => {
    const db = new DurableObjectSqliteDatabase(state.storage);
    const source = { ...targetEnv, MEDIA: sourceMedia };
    const failing = {
      ...source,
      BACKUP_BUCKET: {
        async put() {
          throw new Error("upload failed");
        },
      } as unknown as R2Bucket,
    };
    const results = await Promise.allSettled([
      runBackup(backupConfig, db, failing),
      runBackup(backupConfig, db, source),
    ]);
    expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "UPLOAD_FAILED" } });
    expect(results[1]).toMatchObject({ status: "fulfilled", value: { status: "verified" } });
    const status = await getBackupStatus(backupConfig, db, source);
    expect(status.last_attempt?.status).toBe("verified");
    expect(
      await decryptBackupPoint(source.BACKUP_BUCKET!, source, status.latest_verified!.id),
    ).toMatchObject({ objects: new Map([[key, new TextEncoder().encode("attachment")]]) });
  });
});

function createIsolatedR2() {
  const store = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>();
  const toBytes = async (
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
  ): Promise<Uint8Array> => {
    if (value === null) return new Uint8Array();
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof Uint8Array) return value.slice();
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(
        value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
      );
    }
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
    return new Uint8Array(await new Response(value).arrayBuffer());
  };
  const makeObject = (
    path: string,
    entry: { bytes: Uint8Array; contentType: string; etag: string },
  ) => ({
    key: path,
    size: entry.bytes.byteLength,
    httpEtag: entry.etag,
    httpMetadata: { contentType: entry.contentType },
    arrayBuffer: async () =>
      entry.bytes.buffer.slice(
        entry.bytes.byteOffset,
        entry.bytes.byteOffset + entry.bytes.byteLength,
      ),
    text: async () => new TextDecoder().decode(entry.bytes),
    json: async () => JSON.parse(new TextDecoder().decode(entry.bytes)),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(entry.bytes.slice());
        controller.close();
      },
    }),
  });
  return {
    store,
    async put(
      path: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
      opts?: R2PutOptions,
    ) {
      const bytes = await toBytes(value);
      const contentType =
        (opts?.httpMetadata && !(opts.httpMetadata instanceof Headers)
          ? opts.httpMetadata.contentType
          : undefined) ?? "application/octet-stream";
      const etag = `"${bytes.byteLength}-${store.size + 1}"`;
      if (
        opts?.onlyIf &&
        "etagDoesNotMatch" in opts.onlyIf &&
        opts.onlyIf.etagDoesNotMatch === "*" &&
        store.has(path)
      ) {
        return null;
      }
      store.set(path, { bytes, contentType, etag });
      return makeObject(path, { bytes, contentType, etag }) as unknown as R2Object;
    },
    async get(path: string) {
      const entry = store.get(path);
      return entry ? (makeObject(path, entry) as unknown as R2ObjectBody) : null;
    },
    async head(path: string) {
      const entry = store.get(path);
      return entry
        ? ({
            key: path,
            size: entry.bytes.byteLength,
            httpEtag: entry.etag,
            httpMetadata: { contentType: entry.contentType },
          } as unknown as R2Object)
        : null;
    },
    async delete(keys: string | string[]) {
      for (const path of Array.isArray(keys) ? keys : [keys]) store.delete(path);
    },
    async list(opts?: R2ListOptions) {
      const prefix = opts?.prefix ?? "";
      const objects = [...store.entries()]
        .filter(([path]) => path.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, entry]) => ({
          key: path,
          size: entry.bytes.byteLength,
          httpEtag: entry.etag,
          httpMetadata: { contentType: entry.contentType },
        }));
      return {
        objects,
        truncated: false,
        cursor: undefined,
        delimitedPrefixes: [],
      } as unknown as R2Objects;
    },
  } as unknown as R2Bucket & {
    store: Map<string, { bytes: Uint8Array; contentType: string; etag: string }>;
  };
}

it.each([
  {
    name: "task-only compatibility sample",
    uuid: "10000000-0000-4000-8000-000000000001",
    runInherits: false,
  },
  {
    name: "task+run current write path sample",
    uuid: "30000000-0000-4000-8000-000000000003",
    runInherits: true,
  },
])(
  "backs up, verifies, restores, deduplicates, and reconciles memory import attachment ($name)",
  async ({ uuid, runInherits }) => {
    const importKey = `media/owner/imports/${uuid}.md`;
    const payload = new TextEncoder().encode(`# synthetic-memory-import-${uuid}`);
    const payloadSha = await sha256Hex(payload);
    const sourceMedia = createIsolatedR2();
    const archive = createIsolatedR2();
    const targetMedia = createIsolatedR2();
    await sourceMedia.put(importKey, payload, { httpMetadata: { contentType: "text/markdown" } });

    const sourceEnv: Env = {
      ...bindings,
      MEDIA: sourceMedia,
      BACKUP_BUCKET: archive,
      DATA_ENCRYPTION_KEY: "v03-regression-dek-0123456789abcdef",
      DATA_ENCRYPTION_KEY_ID: "v03k1",
    };

    const { backupId, nextDeduplicatedCount } = await freshTarget(async (db, state) => {
      const hub = new UserHub(state, sourceEnv);
      await hub.bootstrap();
      const apiKeyCipher = await encryptSecret("synthetic-model-secret", sourceEnv);
      await db.run(
        `INSERT INTO app_config (key, value_json, encrypted, updated_at) VALUES ('model_config', ?, 1, 100)`,
        JSON.stringify({ api_key_enc: apiKeyCipher }),
      );
      const task = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "整理导入的记忆",
          prompt: "读取导入笔记",
          source: "memory_import",
          memoryImportPath: `导入/${uuid}.md`,
          memoryImportAttachmentRefs: [importKey],
        },
        100,
      );
      await enqueueTaskRunIdempotent(
        db,
        {
          taskId: task.id,
          triggerSource: "memory_import",
          triggerType: "background_task",
          memoryImportPath: `导入/${uuid}.md`,
          ...(runInherits ? {} : { memoryImportAttachmentRefs: [] }),
        },
        101,
      );

      const snapshot = await exportConsistentSqliteSnapshot(db, 200);
      expect(snapshot.referenced_media_keys).toEqual([importKey]);

      const first = await runBackup(backupConfig, db, sourceEnv, {
        kind: "daily",
        now: () => Date.parse("2026-12-28T02:00:00Z"),
      });
      expect(first.object_count).toBe(1);
      expect(first.deduplicated_count).toBe(0);

      const verified = await verifyBackupPoint(backupConfig, db, sourceEnv, first.id, () =>
        Date.parse("2026-12-28T02:10:00Z"),
      );
      expect(verified).toMatchObject({
        ok: true,
        backup_id: first.id,
        object_count: 1,
        failed_items_count: 0,
        error_code: null,
      });

      const decrypted = await decryptBackupPoint(archive, sourceEnv, first.id);
      expect(decrypted.manifest.format).toBe("shiguang-backup-v1");
      expect(decrypted.manifest.objects.map((o) => o.source_key)).toEqual([importKey]);

      // Second backup (pre_release) retains the daily point and deduplicates identical content.
      const second = await runBackup(backupConfig, db, sourceEnv, {
        kind: "pre_release",
        idempotencyKey: `v03-dedupe-${uuid}`,
        now: () => Date.parse("2026-12-28T02:20:00Z"),
      });
      expect(second.object_count).toBe(1);
      expect(second.deduplicated_count).toBe(1);

      return { backupId: first.id, nextDeduplicatedCount: second.deduplicated_count };
    });
    expect(nextDeduplicatedCount).toBe(1);

    const targetFrozenEnv: Env = { ...sourceEnv, MEDIA: targetMedia, RECOVERY_MODE: "true" };
    const targetNormalEnv: Env = { ...sourceEnv, MEDIA: targetMedia };
    await freshTarget(async (db, state) => {
      const restored = await restoreBackupPoint(db, targetFrozenEnv, backupId);
      expect(restored).toMatchObject({ backupId, objects: 1 });
      expect([...targetMedia.store.keys()]).toEqual([importKey]);
      const restoredObj = await targetMedia.get(importKey);
      expect(restoredObj?.httpMetadata?.contentType).toBe("text/markdown");
      expect(await sha256Hex(new Uint8Array(await restoredObj!.arrayBuffer()))).toBe(payloadSha);

      const frozenHub = new UserHub(state, targetFrozenEnv);
      const reconcile = await frozenHub.reconcileRecovery({
        audit_reference: `v03-regression-${uuid}`,
      });
      expect(reconcile).toMatchObject({
        verified_r2_objects: 1,
        missing_r2_objects: 0,
      });

      const releasedHub = new UserHub(state, targetNormalEnv);
      const unfrozen = await releasedHub.unfreezeRecovery({
        confirm_verified: true,
        reconciliation_id: reconcile.reconciliation_id,
      });
      expect(unfrozen.frozen).toBe(false);
    });
  },
);

it("redacts missing memory import attachment errors during backup and blocks unfreeze via HTTP reconcile until restored", async () => {
  const importKey = "media/owner/imports/40000000-0000-4000-8000-000000000004.md";
  const secretBody = "SENSITIVE_IMPORT_BODY_DO_NOT_LEAK";
  const sourceMedia = createIsolatedR2();
  const archive = createIsolatedR2();
  const sourceEnv: Env = {
    ...bindings,
    MEDIA: sourceMedia,
    BACKUP_BUCKET: archive,
    DATA_ENCRYPTION_KEY: "v03-missing-dek-0123456789abcdef01",
    DATA_ENCRYPTION_KEY_ID: "v03m1",
  };

  // 1. Missing source object aborts backup and keeps object key/secret redacted.
  await freshTarget(async (db, state) => {
    const hub = new UserHub(state, sourceEnv);
    await hub.bootstrap();
    await createTaskRow(
      db,
      {
        kind: "one_off",
        title: "missing-import",
        prompt: secretBody,
        source: "memory_import",
        memoryImportPath: "导入/missing.md",
        memoryImportAttachmentRefs: [importKey],
      },
      100,
    );
    await expect(
      runBackup(backupConfig, db, sourceEnv, { kind: "manual", now: () => 200 }),
    ).rejects.toMatchObject({ code: "MISSING_SOURCE_OBJECT", status: 409 });
    const status = await getBackupStatus(backupConfig, db, sourceEnv);
    const statusJson = JSON.stringify(status);
    expect(status.last_attempt).toMatchObject({
      status: "failed",
      error_code: "MISSING_SOURCE_OBJECT",
    });
    expect(statusJson).not.toContain(importKey);
    expect(statusJson).not.toContain(secretBody);
    expect(statusJson).not.toContain("v03-missing-dek");
  });

  // 2. Missing object in MEDIA during HTTP reconcile returns redacted 409 and blocks unfreeze.
  const ownerHub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
  await runInDurableObject(ownerHub, async (instance, state) => {
    await instance.bootstrap();
    const db = new DurableObjectSqliteDatabase(state.storage);
    await createTaskRow(
      db,
      {
        kind: "one_off",
        title: "reconcile-missing-import",
        prompt: secretBody,
        source: "memory_import",
        memoryImportPath: "导入/missing-reconcile.md",
        memoryImportAttachmentRefs: [importKey],
      },
      100,
    );
    await instance.freezeRecovery("v03_missing_object_drill");
  });

  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  const origin = "https://localhost";
  const headers = {
    cookie: `${SESSION_COOKIE}=${token}`,
    origin,
    "content-type": "application/json",
  };
  const reconcileRes = await worker.fetch(
    new Request(`${origin}/api/settings/security/recovery/reconcile`, {
      method: "POST",
      headers,
      body: JSON.stringify({ audit_reference: "v03-missing-http-drill" }),
    }),
    bindings,
    createExecutionContext(),
  );
  expect(reconcileRes.status).toBe(409);
  const reconcileText = await reconcileRes.text();
  expect(reconcileText).not.toContain(importKey);
  expect(reconcileText).not.toContain(secretBody);
  const reconcileJson = JSON.parse(reconcileText) as {
    reconciliation_id: string;
    verified_r2_objects: number;
    missing_r2_objects: number;
    error: { code: string };
  };
  expect(reconcileJson).toMatchObject({
    verified_r2_objects: 0,
    missing_r2_objects: 1,
    error: { code: "RECOVERY_R2_MISSING" },
  });
  expect(reconcileJson.error.code).not.toBe("MISSING_SOURCE_OBJECT");

  const unfreezeBlocked = await worker.fetch(
    new Request(`${origin}/api/settings/security/recovery/unfreeze`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        confirm_verified: true,
        reconciliation_id: reconcileJson.reconciliation_id,
      }),
    }),
    bindings,
    createExecutionContext(),
  );
  expect(unfreezeBlocked.status).toBe(409);
  expect(await ownerHub.getRecoveryStatus()).toMatchObject({ frozen: true });

  // Restoring the missing object and re-reconciling allows explicit unfreeze.
  await bindings.MEDIA.put(importKey, new TextEncoder().encode("restored-import"), {
    httpMetadata: { contentType: "text/markdown" },
  });
  const reconcileOk = await worker.fetch(
    new Request(`${origin}/api/settings/security/recovery/reconcile`, {
      method: "POST",
      headers,
      body: JSON.stringify({ audit_reference: "v03-restored-http-drill" }),
    }),
    bindings,
    createExecutionContext(),
  );
  expect(reconcileOk.status).toBe(200);
  const okJson = (await reconcileOk.json()) as {
    reconciliation_id: string;
    missing_r2_objects: number;
    verified_r2_objects: number;
  };
  expect(okJson).toMatchObject({ verified_r2_objects: 1, missing_r2_objects: 0 });
  const unfreezeOk = await worker.fetch(
    new Request(`${origin}/api/settings/security/recovery/unfreeze`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        confirm_verified: true,
        reconciliation_id: okJson.reconciliation_id,
      }),
    }),
    bindings,
    createExecutionContext(),
  );
  expect(unfreezeOk.status).toBe(200);
  expect(await ownerHub.getRecoveryStatus()).toMatchObject({ frozen: false });
});

/**
 * Builds an independent synthetic `shiguang-backup-v1` archive in pre-fix format
 * (without invoking `runBackup` or new backup collector logic), only including
 * the explicitly supplied `objectSpecs` in the encrypted archive and manifest.
 */
async function buildSyntheticPreFixV1Point(params: {
  db: DurableObjectSqliteDatabase;
  archive: R2Bucket;
  env: Env;
  backupId: string;
  objectSpecs: Array<{ key: string; bytes: Uint8Array; contentType: string }>;
}) {
  const { db, archive, env: targetEnv, backupId, objectSpecs } = params;
  const createdAt = "2026-12-27T02:00:00.000Z";
  const allTables = await db.all<{ name: string; sql: string | null }>(
    `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
  );
  const virtualTables = new Set(
    allTables.filter((t) => t.sql?.toUpperCase().includes("VIRTUAL TABLE")).map((t) => t.name),
  );
  const isShadow = (name: string) =>
    [...virtualTables].some(
      (vt) =>
        name === vt ||
        name === `${vt}_data` ||
        name === `${vt}_idx` ||
        name === `${vt}_docsize` ||
        name === `${vt}_config` ||
        name === `${vt}_content`,
    );

  const tables: Record<string, Array<Record<string, unknown>>> = {};
  const tableCounts: Record<string, number> = {};
  for (const entry of allTables) {
    if (entry.name.startsWith("_cf_") || isShadow(entry.name)) continue;
    const rows = await db.all<Record<string, unknown>>(
      `SELECT * FROM "${entry.name.replaceAll('"', '""')}"`,
    );
    tables[entry.name] = rows.map((row) => {
      const encoded: Record<string, unknown> = {};
      for (const [col, val] of Object.entries(row)) {
        if (val instanceof Uint8Array)
          encoded[col] = { __shiguang_blob_b64u: base64UrlEncode(val) };
        else if (val instanceof ArrayBuffer)
          encoded[col] = { __shiguang_blob_b64u: base64UrlEncode(new Uint8Array(val)) };
        else encoded[col] = val;
      }
      return encoded;
    });
    tableCounts[entry.name] = rows.length;
  }

  const snapshot = {
    format: "shiguang-sqlite-snapshot-v1" as const,
    captured_at: createdAt,
    tables,
    table_counts: tableCounts,
    referenced_media_keys: objectSpecs.map((spec) => spec.key).sort(),
  };
  const snapshotKey = `snapshots/${backupId}.db.enc`;
  const snapshotEnc = await encryptBackupBytes(
    new TextEncoder().encode(JSON.stringify(snapshot)),
    targetEnv,
    snapshotKey,
  );
  await archive.put(snapshotKey, snapshotEnc.ciphertext, {
    httpMetadata: { contentType: "application/octet-stream" },
  });

  const manifestObjects: BackupManifestObject[] = [];
  const keyIds = new Set<string>([snapshotEnc.keyId]);
  for (const spec of objectSpecs) {
    const plainSha = await sha256Hex(spec.bytes);
    const backupKey = `objects/${snapshotEnc.keyId}/${plainSha}.enc`;
    const enc = await encryptBackupBytes(spec.bytes, targetEnv, backupKey);
    await archive.put(backupKey, enc.ciphertext, {
      httpMetadata: { contentType: "application/octet-stream" },
    });
    keyIds.add(enc.keyId);
    manifestObjects.push({
      source_key: spec.key,
      backup_key: backupKey,
      content_type: spec.contentType,
      plaintext_sha256: enc.plaintextSha256,
      plaintext_bytes: enc.plaintextBytes,
      ciphertext_sha256: enc.ciphertextSha256,
      ciphertext_bytes: enc.ciphertextBytes,
      key_id: enc.keyId,
      deduplicated: false,
    });
  }

  const [businessSchemaVersion, runtimeSchemaVersion] = await Promise.all([
    readBusinessSchemaVersion(db),
    readRuntimeSchemaVersion(db),
  ]);
  const draftManifest: Omit<BackupManifest, "manifest_checksum"> = {
    format: "shiguang-backup-v1",
    backup_id: backupId,
    kind: "daily",
    idempotency_key: `daily:2026-12-27`,
    created_at: createdAt,
    verified_at: createdAt,
    app_version: "0.9.0-prefix",
    business_schema_version: businessSchemaVersion,
    runtime_schema_version: runtimeSchemaVersion,
    encryption: {
      format: "v1",
      key_id: snapshotEnc.keyId,
      object_key_ids: [...keyIds].sort(),
    },
    db_snapshot: {
      object_key: snapshotKey,
      plaintext_sha256: snapshotEnc.plaintextSha256,
      plaintext_bytes: snapshotEnc.plaintextBytes,
      ciphertext_sha256: snapshotEnc.ciphertextSha256,
      ciphertext_bytes: snapshotEnc.ciphertextBytes,
      key_id: snapshotEnc.keyId,
      table_counts: tableCounts,
    },
    objects: manifestObjects,
  };
  const manifestChecksum = await computeCanonicalChecksum(draftManifest);
  const fullManifest: BackupManifest = { ...draftManifest, manifest_checksum: manifestChecksum };
  const manifestKey = `manifests/${backupId}.json.enc`;
  const manifestEnc = await encryptBackupBytes(
    new TextEncoder().encode(JSON.stringify(fullManifest)),
    targetEnv,
    manifestKey,
  );
  await archive.put(manifestKey, manifestEnc.ciphertext, {
    httpMetadata: { contentType: "application/octet-stream" },
  });
  return { backupId, businessSchemaVersion, runtimeSchemaVersion };
}

describe("DEF-08 (#70): unified memory import attachment backup and recovery integrity", () => {
  it("backs up, verifies, restores, reconciles, and unfreezes run-only memory import attachment with exact identity, content, and media type", async () => {
    const runOnlyKey = "media/owner/imports/20000000-0000-4000-8000-000000000002.md";
    const payload = new TextEncoder().encode("# synthetic-run-only-memory-import");
    const payloadSha = await sha256Hex(payload);
    const sourceMedia = createIsolatedR2();
    const archive = createIsolatedR2();
    const targetMedia = createIsolatedR2();
    await sourceMedia.put(runOnlyKey, payload, { httpMetadata: { contentType: "text/markdown" } });

    const sourceEnv: Env = {
      ...bindings,
      MEDIA: sourceMedia,
      BACKUP_BUCKET: archive,
      DATA_ENCRYPTION_KEY: "def08-runonly-dek-0123456789abcdef",
      DATA_ENCRYPTION_KEY_ID: "d08k1",
    };

    const backupId = await freshTarget(async (db, state) => {
      const hub = new UserHub(state, sourceEnv);
      await hub.bootstrap();
      const task = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "run-only-import",
          prompt: "整理运行独有附件",
          source: "memory_import",
          memoryImportPath: "导入/run-only.md",
          memoryImportAttachmentRefs: [],
        },
        100,
      );
      await createTaskRunRow(
        db,
        {
          taskId: task.id,
          sessionKind: "task",
          status: "done",
          triggerType: "background_task",
          triggerSource: "memory_import",
          memoryImportPath: "导入/run-only.md",
          memoryImportAttachmentRefs: [runOnlyKey],
        },
        101,
      );

      const snapshot = await exportConsistentSqliteSnapshot(db, 200);
      expect(snapshot.referenced_media_keys).toEqual([runOnlyKey]);

      const first = await runBackup(backupConfig, db, sourceEnv, {
        kind: "daily",
        now: () => Date.parse("2026-12-28T02:00:00Z"),
      });
      expect(first.status).toBe("verified");
      expect(first.object_count).toBe(1);
      expect(first.deduplicated_count).toBe(0);

      const verified = await verifyBackupPoint(backupConfig, db, sourceEnv, first.id, () =>
        Date.parse("2026-12-28T02:10:00Z"),
      );
      expect(verified).toMatchObject({
        ok: true,
        backup_id: first.id,
        object_count: 1,
        failed_items_count: 0,
        error_code: null,
      });

      const decrypted = await decryptBackupPoint(archive, sourceEnv, first.id);
      expect(decrypted.manifest.format).toBe("shiguang-backup-v1");
      expect(decrypted.manifest.objects.map((o) => o.source_key)).toEqual([runOnlyKey]);

      const second = await runBackup(backupConfig, db, sourceEnv, {
        kind: "pre_release",
        idempotencyKey: "def08-runonly-dedupe",
        now: () => Date.parse("2026-12-28T02:20:00Z"),
      });
      expect(second.object_count).toBe(1);
      expect(second.deduplicated_count).toBe(1);
      return first.id;
    });

    const targetFrozenEnv: Env = { ...sourceEnv, MEDIA: targetMedia, RECOVERY_MODE: "true" };
    const targetNormalEnv: Env = { ...sourceEnv, MEDIA: targetMedia };
    await freshTarget(async (db, state) => {
      const restored = await restoreBackupPoint(db, targetFrozenEnv, backupId);
      expect(restored).toMatchObject({ backupId, objects: 1 });
      expect([...targetMedia.store.keys()]).toEqual([runOnlyKey]);
      const obj = await targetMedia.get(runOnlyKey);
      expect(obj?.httpMetadata?.contentType).toBe("text/markdown");
      expect(await sha256Hex(new Uint8Array(await obj!.arrayBuffer()))).toBe(payloadSha);

      const frozenHub = new UserHub(state, targetFrozenEnv);
      const reconcile = await frozenHub.reconcileRecovery({
        audit_reference: "def08-runonly-reconcile",
      });
      expect(reconcile).toMatchObject({
        verified_r2_objects: 1,
        missing_r2_objects: 0,
      });

      const releasedHub = new UserHub(state, targetNormalEnv);
      const unfrozen = await releasedHub.unfreezeRecovery({
        confirm_verified: true,
        reconciliation_id: reconcile.reconciliation_id,
      });
      expect(unfrozen.frozen).toBe(false);
    });
  });

  it("collects union of distinct, shared, string, and structured refs across tasks and runs, deduplicates normalized keys, and excludes agent/ temporary objects", async () => {
    const taskOnlyKey = "media/owner/imports/50000000-0000-4000-8000-000000000001.md";
    const runOnlyKey = "media/owner/imports/50000000-0000-4000-8000-000000000002.png";
    const sharedKey = "media/owner/imports/50000000-0000-4000-8000-000000000003.txt";
    const structTaskKey = "media/owner/imports/50000000-0000-4000-8000-000000000004.json";
    const structRunKey = "media/owner/imports/50000000-0000-4000-8000-000000000005.csv";
    const tempKeys = [
      "agent/tmp/task-scratch.txt",
      "agent/tmp/run-scratch.txt",
      "agent/tmp/struct-scratch.txt",
    ];

    const persistentSpecs = [
      { key: taskOnlyKey, body: "task-only-body", type: "text/markdown" },
      { key: runOnlyKey, body: "run-only-png-bytes", type: "image/png" },
      { key: sharedKey, body: "shared-body", type: "text/plain" },
      { key: structTaskKey, body: '{"a":1}', type: "application/json" },
      { key: structRunKey, body: "col1,col2\n1,2", type: "text/csv" },
    ];
    const sourceMedia = createIsolatedR2();
    const archive = createIsolatedR2();
    const targetMedia = createIsolatedR2();
    for (const spec of persistentSpecs) {
      await sourceMedia.put(spec.key, new TextEncoder().encode(spec.body), {
        httpMetadata: { contentType: spec.type },
      });
    }
    for (const tempKey of tempKeys) {
      await sourceMedia.put(tempKey, new TextEncoder().encode("ephemeral"), {
        httpMetadata: { contentType: "text/plain" },
      });
    }

    const sourceEnv: Env = {
      ...bindings,
      MEDIA: sourceMedia,
      BACKUP_BUCKET: archive,
      DATA_ENCRYPTION_KEY: "def08-union-dek-0123456789abcdef01",
      DATA_ENCRYPTION_KEY_ID: "d08u1",
    };

    const expectedKeys = persistentSpecs.map((s) => s.key).sort();
    const backupId = await freshTarget(async (db, state) => {
      const hub = new UserHub(state, sourceEnv);
      await hub.bootstrap();

      // Task 1: task-only string + shared string (with whitespace) + structured task ref + agent/ temp
      const task1 = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "union-task-1",
          prompt: "p1",
          source: "memory_import",
          memoryImportPath: "导入/u1.md",
          memoryImportAttachmentRefs: [],
        },
        100,
      );
      await db.run(
        `UPDATE tasks SET memory_import_attachment_refs_json = ? WHERE id = ?`,
        JSON.stringify([
          taskOnlyKey,
          `  ${sharedKey}  `,
          { r2_key: structTaskKey },
          tempKeys[0],
          { r2_key: ` ${tempKeys[2]} ` },
        ]),
        task1.id,
      );

      // Run 1: distinct run-only string + duplicate shared as structured object + agent/ temp
      await createTaskRunRow(
        db,
        {
          taskId: task1.id,
          sessionKind: "task",
          status: "done",
          triggerType: "background_task",
          triggerSource: "memory_import",
          memoryImportPath: "导入/u1.md",
          memoryImportAttachmentRefs: [],
        },
        101,
      );
      const run1 = await db.get<{ id: string }>(
        `SELECT id FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`,
        task1.id,
      );
      await db.run(
        `UPDATE task_runs SET memory_import_attachment_refs_json = ? WHERE id = ?`,
        JSON.stringify([
          runOnlyKey,
          { r2_key: sharedKey },
          sharedKey,
          { r2_key: `  ${structRunKey}  ` },
          tempKeys[1],
        ]),
        run1!.id,
      );

      // Second task referencing the same shared object must still deduplicate to 1 copy.
      const task2 = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "union-task-2",
          prompt: "p2",
          source: "memory_import",
          memoryImportPath: "导入/u2.md",
          memoryImportAttachmentRefs: [sharedKey],
        },
        102,
      );
      await enqueueTaskRunIdempotent(
        db,
        {
          taskId: task2.id,
          triggerSource: "memory_import",
          triggerType: "background_task",
          memoryImportAttachmentRefs: [structRunKey, tempKeys[0]!],
        },
        103,
      );

      const snapshot = await exportConsistentSqliteSnapshot(db, 200);
      expect(snapshot.referenced_media_keys).toEqual(expectedKeys);

      const backup = await runBackup(backupConfig, db, sourceEnv, {
        kind: "manual",
        now: () => Date.parse("2026-12-28T03:00:00Z"),
      });
      expect(backup.object_count).toBe(expectedKeys.length);
      expect(backup.deduplicated_count).toBe(0);

      const decrypted = await decryptBackupPoint(archive, sourceEnv, backup.id);
      expect(decrypted.manifest.objects.map((o) => o.source_key).sort()).toEqual(expectedKeys);
      for (const tempKey of tempKeys) {
        expect(decrypted.objects.has(tempKey)).toBe(false);
      }
      return backup.id;
    });

    const targetFrozenEnv: Env = { ...sourceEnv, MEDIA: targetMedia, RECOVERY_MODE: "true" };
    const targetNormalEnv: Env = { ...sourceEnv, MEDIA: targetMedia };
    await freshTarget(async (db, state) => {
      const restored = await restoreBackupPoint(db, targetFrozenEnv, backupId);
      expect(restored.objects).toBe(expectedKeys.length);
      expect([...targetMedia.store.keys()].sort()).toEqual(expectedKeys);
      for (const spec of persistentSpecs) {
        const obj = await targetMedia.get(spec.key);
        expect(obj?.httpMetadata?.contentType).toBe(spec.type);
        expect(await obj?.text()).toBe(spec.body);
      }
      for (const tempKey of tempKeys) {
        expect(await targetMedia.head(tempKey)).toBeNull();
      }

      const frozenHub = new UserHub(state, targetFrozenEnv);
      const reconcile = await frozenHub.reconcileRecovery({
        audit_reference: "def08-union-reconcile",
      });
      expect(reconcile).toMatchObject({
        verified_r2_objects: expectedKeys.length,
        missing_r2_objects: 0,
      });

      const releasedHub = new UserHub(state, targetNormalEnv);
      expect(
        (
          await releasedHub.unfreezeRecovery({
            confirm_verified: true,
            reconciliation_id: reconcile.reconciliation_id,
          })
        ).frozen,
      ).toBe(false);
    });
  });

  it("fails closed with redacted diagnostics when a run-only attachment is missing in source media during backup", async () => {
    const missingRunKey = "media/owner/imports/60000000-0000-4000-8000-000000000001.md";
    const sourceMedia = createIsolatedR2();
    const archive = createIsolatedR2();
    const sourceEnv: Env = {
      ...bindings,
      MEDIA: sourceMedia,
      BACKUP_BUCKET: archive,
      DATA_ENCRYPTION_KEY: "def08-missing-run-dek-0123456789ab",
      DATA_ENCRYPTION_KEY_ID: "d08m1",
    };

    await freshTarget(async (db, state) => {
      const hub = new UserHub(state, sourceEnv);
      await hub.bootstrap();
      const task = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "missing-run-only",
          prompt: "SECRET_PROMPT_DO_NOT_LEAK",
          source: "memory_import",
          memoryImportPath: "导入/missing-run.md",
          memoryImportAttachmentRefs: [],
        },
        100,
      );
      await createTaskRunRow(
        db,
        {
          taskId: task.id,
          sessionKind: "task",
          status: "done",
          triggerType: "background_task",
          triggerSource: "memory_import",
          memoryImportPath: "导入/missing-run.md",
          memoryImportAttachmentRefs: [missingRunKey],
        },
        101,
      );

      await expect(
        runBackup(backupConfig, db, sourceEnv, { kind: "manual", now: () => 200 }),
      ).rejects.toMatchObject({ code: "MISSING_SOURCE_OBJECT", status: 409 });

      const status = await getBackupStatus(backupConfig, db, sourceEnv);
      expect(status.latest_verified).toBeNull();
      expect(status.last_attempt).toMatchObject({
        status: "failed",
        error_code: "MISSING_SOURCE_OBJECT",
      });
      const statusText = JSON.stringify(status);
      expect(statusText).not.toContain(missingRunKey);
      expect(statusText).not.toContain("SECRET_PROMPT_DO_NOT_LEAK");
    });
  });

  it.each([
    { label: "malformed JSON in tasks", table: "tasks" as const, raw: "[broken-secret-ref" },
    { label: "malformed JSON in task_runs", table: "task_runs" as const, raw: "{bad-secret-ref" },
    {
      label: "non-array object in task_runs",
      table: "task_runs" as const,
      raw: '{"r2_key":"media/owner/imports/secret-obj.md"}',
    },
    {
      label: "invalid array entry in tasks",
      table: "tasks" as const,
      raw: '["media/owner/imports/ok.md", 123]',
    },
    {
      label: "structured object missing r2_key in task_runs",
      table: "task_runs" as const,
      raw: '[{"name":"secret-name.md"}]',
    },
  ])(
    "rejects unparseable reference ($label) during backup and recovery reconcile without leaking details and blocks unfreeze",
    async ({ table, raw }) => {
      const secretToken = raw.includes("secret") ? raw : "secret-name.md";
      const sourceMedia = createIsolatedR2();
      const archive = createIsolatedR2();
      const sourceEnv: Env = {
        ...bindings,
        MEDIA: sourceMedia,
        BACKUP_BUCKET: archive,
        DATA_ENCRYPTION_KEY: "def08-badref-dek-0123456789abcdef0",
        DATA_ENCRYPTION_KEY_ID: "d08b1",
      };

      await freshTarget(async (db, state) => {
        const hub = new UserHub(state, sourceEnv);
        await hub.bootstrap();
        const task = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: "bad-ref-task",
            prompt: "p",
            source: "memory_import",
            memoryImportPath: "导入/bad-ref.md",
            memoryImportAttachmentRefs: [],
          },
          100,
        );
        const run = await createTaskRunRow(
          db,
          {
            taskId: task.id,
            sessionKind: "task",
            status: "done",
            triggerType: "background_task",
            triggerSource: "memory_import",
            memoryImportPath: "导入/bad-ref.md",
            memoryImportAttachmentRefs: [],
          },
          101,
        );
        const targetId = table === "tasks" ? task.id : run.id;
        await db.run(
          `UPDATE ${table} SET memory_import_attachment_refs_json = ? WHERE id = ?`,
          raw,
          targetId,
        );

        await expect(
          runBackup(backupConfig, db, sourceEnv, { kind: "manual", now: () => 200 }),
        ).rejects.toMatchObject({ code: "INVALID_MEDIA_REFERENCE", status: 409 });

        const status = await getBackupStatus(backupConfig, db, sourceEnv);
        expect(status.latest_verified).toBeNull();
        expect(status.last_attempt).toMatchObject({
          status: "failed",
          error_code: "INVALID_MEDIA_REFERENCE",
        });
        expect(JSON.stringify(status)).not.toContain(secretToken);
        expect(JSON.stringify(status)).not.toContain("secret-obj");
        expect(JSON.stringify(status)).not.toContain("secret-name");
      });

      // Verify recovery reconcile stage error code, redaction, and unfreeze block via HTTP.
      const ownerHub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
      await runInDurableObject(ownerHub, async (instance, state) => {
        await instance.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        const task = await createTaskRow(
          db,
          {
            kind: "one_off",
            title: "bad-ref-http",
            prompt: "p",
            source: "memory_import",
            memoryImportPath: "导入/bad-ref-http.md",
            memoryImportAttachmentRefs: [],
          },
          100,
        );
        const run = await createTaskRunRow(
          db,
          {
            taskId: task.id,
            sessionKind: "task",
            status: "done",
            triggerType: "background_task",
            triggerSource: "memory_import",
            memoryImportPath: "导入/bad-ref-http.md",
            memoryImportAttachmentRefs: [],
          },
          101,
        );
        await instance.freezeRecovery("def08_bad_ref_drill");
        // Establish a passing reconciliation first, then inject corrupt reference to ensure stale id cannot unfreeze.
        const firstPass = await instance.reconcileRecovery({
          audit_reference: "def08-before-corrupt",
        });
        const targetId = table === "tasks" ? task.id : run.id;
        await db.run(
          `UPDATE ${table} SET memory_import_attachment_refs_json = ? WHERE id = ?`,
          raw,
          targetId,
        );

        const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
        const origin = "https://localhost";
        const headers = {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin,
          "content-type": "application/json",
        };
        const reconcileRes = await worker.fetch(
          new Request(`${origin}/api/settings/security/recovery/reconcile`, {
            method: "POST",
            headers,
            body: JSON.stringify({ audit_reference: "def08-bad-ref-reconcile" }),
          }),
          bindings,
          createExecutionContext(),
        );
        expect(reconcileRes.status).toBe(409);
        const reconcileText = await reconcileRes.text();
        expect(reconcileText).not.toContain(raw);
        expect(reconcileText).not.toContain("secret-obj");
        expect(reconcileText).not.toContain("secret-name");
        expect(JSON.parse(reconcileText)).toMatchObject({
          error: { code: "RECOVERY_MEDIA_REFERENCE_INVALID" },
        });

        const unfreezeRes = await worker.fetch(
          new Request(`${origin}/api/settings/security/recovery/unfreeze`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              confirm_verified: true,
              reconciliation_id: firstPass.reconciliation_id,
            }),
          }),
          bindings,
          createExecutionContext(),
        );
        expect(unfreezeRes.status).toBe(409);
        expect(await instance.getRecoveryStatus()).toMatchObject({ frozen: true });
      });
    },
  );

  it("maintains read and restore compatibility for simulated pre-fix shiguang-backup-v1 format snapshots and still blocks unfreeze on incomplete snapshots until backfilled", async () => {
    const sharedKey = "media/owner/imports/70000000-0000-4000-8000-000000000001.md";
    const missingRunKey = "media/owner/imports/70000000-0000-4000-8000-000000000002.md";
    const sharedBytes = new TextEncoder().encode("# prefix-shared-doc");
    const missingRunBytes = new TextEncoder().encode("# prefix-omitted-run-doc");
    const sharedSha = await sha256Hex(sharedBytes);
    const archiveComplete = createIsolatedR2();
    const archiveIncomplete = createIsolatedR2();
    const targetMediaComplete = createIsolatedR2();
    const targetMediaIncomplete = createIsolatedR2();

    const drillEnv: Env = {
      ...bindings,
      DATA_ENCRYPTION_KEY: "def08-prefix-compat-dek-0123456789",
      DATA_ENCRYPTION_KEY_ID: "pfk1",
    };

    // 1. Pre-fix complete v1 snapshot (Task+Run shared attachment present in manifest).
    const completeId = "bkp_prefix_complete_v1";
    await freshTarget(async (db) => {
      await initializeSchema(db);
      await SqliteStorage.open(db, { prefix: "pi_" });
      const apiKeyCipher = await encryptSecret("prefix-model-secret", drillEnv);
      await db.run(
        `INSERT INTO app_config (key, value_json, encrypted, updated_at) VALUES ('model_config', ?, 1, 100)`,
        JSON.stringify({ api_key_enc: apiKeyCipher }),
      );
      const task = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "prefix-complete",
          prompt: "p",
          source: "memory_import",
          memoryImportPath: "导入/prefix-complete.md",
          memoryImportAttachmentRefs: [sharedKey],
        },
        100,
      );
      await createTaskRunRow(
        db,
        {
          taskId: task.id,
          sessionKind: "task",
          status: "done",
          triggerType: "background_task",
          triggerSource: "memory_import",
          memoryImportPath: "导入/prefix-complete.md",
          memoryImportAttachmentRefs: [sharedKey],
        },
        101,
      );
      const built = await buildSyntheticPreFixV1Point({
        db,
        archive: archiveComplete,
        env: drillEnv,
        backupId: completeId,
        objectSpecs: [{ key: sharedKey, bytes: sharedBytes, contentType: "text/markdown" }],
      });
      expect(built.businessSchemaVersion).toBe(CURRENT_BUSINESS_SCHEMA_VERSION);
      expect(built.runtimeSchemaVersion).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
    });

    await freshTarget(async (db, state) => {
      const frozenEnv: Env = {
        ...drillEnv,
        BACKUP_BUCKET: archiveComplete,
        MEDIA: targetMediaComplete,
        RECOVERY_MODE: "true",
      };
      const normalEnv: Env = {
        ...drillEnv,
        BACKUP_BUCKET: archiveComplete,
        MEDIA: targetMediaComplete,
      };

      // Wrong key check still fails closed.
      await expect(
        restoreBackupPoint(
          db,
          { ...frozenEnv, DATA_ENCRYPTION_KEY: "wrong-prefix-compat-key-0123456789" },
          completeId,
        ),
      ).rejects.toMatchObject({ code: "SECRET_DECRYPT_FAILED" });

      const restored = await restoreBackupPoint(db, frozenEnv, completeId);
      expect(restored).toMatchObject({ backupId: completeId, objects: 1 });
      const obj = await targetMediaComplete.get(sharedKey);
      expect(obj?.httpMetadata?.contentType).toBe("text/markdown");
      expect(await sha256Hex(new Uint8Array(await obj!.arrayBuffer()))).toBe(sharedSha);

      const frozenHub = new UserHub(state, frozenEnv);
      const reconcile = await frozenHub.reconcileRecovery({
        audit_reference: "def08-prefix-complete-reconcile",
      });
      expect(reconcile).toMatchObject({ verified_r2_objects: 1, missing_r2_objects: 0 });
      const releasedHub = new UserHub(state, normalEnv);
      expect(
        (
          await releasedHub.unfreezeRecovery({
            confirm_verified: true,
            reconciliation_id: reconcile.reconciliation_id,
          })
        ).frozen,
      ).toBe(false);
    });

    // 2. Pre-fix incomplete v1 snapshot (Run-only attachment omitted from manifest, simulating DEF-08).
    const incompleteId = "bkp_prefix_incomplete_v1";
    await freshTarget(async (db) => {
      await initializeSchema(db);
      await SqliteStorage.open(db, { prefix: "pi_" });
      const task = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "prefix-incomplete",
          prompt: "p",
          source: "memory_import",
          memoryImportPath: "导入/prefix-incomplete.md",
          memoryImportAttachmentRefs: [],
        },
        100,
      );
      await createTaskRunRow(
        db,
        {
          taskId: task.id,
          sessionKind: "task",
          status: "done",
          triggerType: "background_task",
          triggerSource: "memory_import",
          memoryImportPath: "导入/prefix-incomplete.md",
          memoryImportAttachmentRefs: [missingRunKey],
        },
        101,
      );
      await buildSyntheticPreFixV1Point({
        db,
        archive: archiveIncomplete,
        env: drillEnv,
        backupId: incompleteId,
        objectSpecs: [],
      });
    });

    await freshTarget(async (db, state) => {
      const frozenEnv: Env = {
        ...drillEnv,
        BACKUP_BUCKET: archiveIncomplete,
        MEDIA: targetMediaIncomplete,
        RECOVERY_MODE: "true",
      };
      const normalEnv: Env = {
        ...drillEnv,
        BACKUP_BUCKET: archiveIncomplete,
        MEDIA: targetMediaIncomplete,
      };
      const restored = await restoreBackupPoint(db, frozenEnv, incompleteId);
      expect(restored).toMatchObject({ backupId: incompleteId, objects: 0 });
      const frozenHub = new UserHub(state, frozenEnv);
      const incompleteReconcile = await frozenHub.reconcileRecovery({
        audit_reference: "def08-prefix-incomplete-reconcile",
      });
      expect(incompleteReconcile).toMatchObject({
        verified_r2_objects: 0,
        missing_r2_objects: 1,
      });
      const releasedHub = new UserHub(state, normalEnv);
      await expect(
        releasedHub.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: incompleteReconcile.reconciliation_id,
        }),
      ).rejects.toMatchObject({ code: "RECOVERY_R2_MISSING" });
      expect(await releasedHub.getRecoveryStatus()).toMatchObject({ frozen: true });

      // Independently backfilling the missing object and re-reconciling permits explicit unfreeze.
      await targetMediaIncomplete.put(missingRunKey, missingRunBytes, {
        httpMetadata: { contentType: "text/markdown" },
      });
      const afterBackfill = await releasedHub.reconcileRecovery({
        audit_reference: "def08-prefix-backfilled-reconcile",
      });
      expect(afterBackfill).toMatchObject({ verified_r2_objects: 1, missing_r2_objects: 0 });
      expect(
        (
          await releasedHub.unfreezeRecovery({
            confirm_verified: true,
            reconciliation_id: afterBackfill.reconciliation_id,
          })
        ).frozen,
      ).toBe(false);
    });
  });

  it("allows legitimate empty media collections while preserving valid refs, deduplication, and temp exclusion", async () => {
    const validTables = {
      moment_attachments: [{ r2_key: null }, { r2_key: undefined }],
      artifact_revisions: [{ r2_key: null }, { r2_key: undefined }],
      bot_profile: [{ avatar_url: null }, { avatar_url: "avatar://preset/sunrise" }],
      tasks: [
        { memory_import_attachment_refs_json: null },
        { memory_import_attachment_refs_json: "[]" },
        { memory_import_attachment_refs_json: "  []  " },
        { memory_import_attachment_refs_json: '["agent/tmp/ignored-task.txt"]' },
      ],
      task_runs: [
        { memory_import_attachment_refs_json: undefined },
        { memory_import_attachment_refs_json: "[]" },
        { memory_import_attachment_refs_json: '[{"r2_key":"agent/tmp/ignored-run.txt"}]' },
      ],
    };
    expect(collectMediaKeysFromTables(validTables)).toEqual([]);

    const sourceMedia = createIsolatedR2();
    const archive = createIsolatedR2();
    const sourceEnv: Env = {
      ...bindings,
      MEDIA: sourceMedia,
      BACKUP_BUCKET: archive,
      DATA_ENCRYPTION_KEY: "def08-empty-dek-0123456789abcdef01",
      DATA_ENCRYPTION_KEY_ID: "d08e1",
    };

    await freshTarget(async (db, state) => {
      const hub = new UserHub(state, sourceEnv);
      await hub.bootstrap();
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at) VALUES ('mom_link', 'link-only', 1, 1, 1)`,
      );
      await db.run(
        `INSERT INTO moment_attachments (id, moment_id, kind, r2_key, url, created_at) VALUES ('att_link', 'mom_link', 'link', NULL, 'https://example.com', 1)`,
      );
      await db.run(
        `INSERT INTO artifacts (id, title, type, share_epoch, created_at, updated_at) VALUES ('art_inline', 'inline', 'document', 0, 1, 1)`,
      );
      await db.run(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, content_text, r2_key, created_at)
         VALUES ('arev_inline', 'art_inline', 1, 'inline', 'document', 'text/markdown', '# text', NULL, 1)`,
      );
      await db.run(`UPDATE bot_profile SET avatar_url = 'avatar://preset/sunrise' WHERE id = 1`);
      const task = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "empty-refs-task",
          prompt: "p",
          source: "memory_import",
          memoryImportPath: "导入/empty.md",
          memoryImportAttachmentRefs: [],
        },
        100,
      );
      await db.run(
        `UPDATE tasks SET memory_import_attachment_refs_json = '  []  ' WHERE id = ?`,
        task.id,
      );
      await createTaskRunRow(
        db,
        {
          taskId: task.id,
          sessionKind: "task",
          status: "done",
          triggerType: "background_task",
          triggerSource: "memory_import",
          memoryImportPath: "导入/empty.md",
          memoryImportAttachmentRefs: [],
        },
        101,
      );

      const backup = await runBackup(backupConfig, db, sourceEnv, {
        kind: "manual",
        now: () => Date.parse("2026-12-28T04:00:00Z"),
      });
      expect(backup.status).toBe("verified");
      expect(backup.object_count).toBe(0);

      await hub.freezeRecovery("def08_empty_positive_drill");
      const reconcile = await hub.reconcileRecovery({
        audit_reference: "def08-empty-positive-reconcile",
      });
      expect(reconcile).toMatchObject({ verified_r2_objects: 0, missing_r2_objects: 0 });
    });
  });

  it.each([
    {
      label: "class1: empty string column in tasks",
      target: "tasks" as const,
      raw: "",
    },
    {
      label: "class1: whitespace-only column in tasks",
      target: "tasks" as const,
      raw: "   \t\n  ",
    },
    {
      label: "class1: empty string column in task_runs",
      target: "task_runs" as const,
      raw: "",
    },
    {
      label: "class1: whitespace-only column in task_runs",
      target: "task_runs" as const,
      raw: "   ",
    },
    {
      label: "class2: empty string element in tasks array",
      target: "tasks" as const,
      raw: '[""]',
    },
    {
      label: "class2: whitespace-only element alongside valid key in tasks array",
      target: "tasks" as const,
      raw: '["media/owner/imports/valid-secret-marker.md", "   "]',
    },
    {
      label: "class2: structured object with empty r2_key in tasks array",
      target: "tasks" as const,
      raw: '[{"r2_key":""}]',
    },
    {
      label: "class2: whitespace-only element in task_runs array",
      target: "task_runs" as const,
      raw: '["   "]',
    },
    {
      label: "class2: structured object with whitespace-only r2_key in task_runs array",
      target: "task_runs" as const,
      raw: JSON.stringify([{ r2_key: "  \t  " }]),
    },
    {
      label: "class2: blank r2_key in moment_attachments",
      target: "moment_attachments" as const,
      raw: "   ",
    },
    {
      label: "class2: empty r2_key in artifact_revisions",
      target: "artifact_revisions" as const,
      raw: "",
    },
    {
      label: "class2: blank media path in bot_profile.avatar_url",
      target: "bot_profile" as const,
      raw: "/api/media/   ",
    },
  ])(
    "fails closed on blank/corrupted media reference ($label) across backup and recovery reconcile without marking success or leaking details",
    async ({ target, raw }) => {
      const sentinelKey = "media/owner/imports/valid-secret-marker.md";
      const sentinelMomentContent = "SENTINEL_MOMENT_CONTENT_DO_NOT_LEAK";
      const sourceMedia = createIsolatedR2();
      const archive = createIsolatedR2();
      await sourceMedia.put(sentinelKey, new TextEncoder().encode("sentinel-body"), {
        httpMetadata: { contentType: "text/markdown" },
      });
      const sourceEnv: Env = {
        ...bindings,
        MEDIA: sourceMedia,
        BACKUP_BUCKET: archive,
        DATA_ENCRYPTION_KEY: "def08-blankref-dek-0123456789abcdef",
        DATA_ENCRYPTION_KEY_ID: "d08r1",
      };

      const injectCorruptRef = async (db: DurableObjectSqliteDatabase) => {
        if (target === "tasks" || target === "task_runs") {
          const task = await createTaskRow(
            db,
            {
              kind: "one_off",
              title: "blank-ref-task",
              prompt: sentinelMomentContent,
              source: "memory_import",
              memoryImportPath: "导入/blank-ref.md",
              memoryImportAttachmentRefs: [],
            },
            100,
          );
          const run = await createTaskRunRow(
            db,
            {
              taskId: task.id,
              sessionKind: "task",
              status: "done",
              triggerType: "background_task",
              triggerSource: "memory_import",
              memoryImportPath: "导入/blank-ref.md",
              memoryImportAttachmentRefs: [],
            },
            101,
          );
          await db.run(
            `UPDATE ${target} SET memory_import_attachment_refs_json = ? WHERE id = ?`,
            raw,
            target === "tasks" ? task.id : run.id,
          );
        } else if (target === "moment_attachments") {
          await db.run(
            `INSERT INTO moments (id, content, happened_at, created_at, updated_at) VALUES ('mom_blank', ?, 1, 1, 1)`,
            sentinelMomentContent,
          );
          await db.run(
            `INSERT INTO moment_attachments (id, moment_id, kind, r2_key, created_at) VALUES ('att_blank', 'mom_blank', 'file', ?, 1)`,
            raw,
          );
        } else if (target === "artifact_revisions") {
          await db.run(
            `INSERT INTO artifacts (id, title, type, share_epoch, created_at, updated_at) VALUES ('art_blank', 'blank', 'file', 0, 1, 1)`,
          );
          await db.run(
            `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, r2_key, created_at)
             VALUES ('arev_blank', 'art_blank', 1, 'blank', 'file', 'application/octet-stream', ?, 1)`,
            raw,
          );
        } else {
          await db.run(`UPDATE bot_profile SET avatar_url = ? WHERE id = 1`, raw);
        }
      };

      // 1. Backup stage: prior valid point stays intact; blank ref fails closed with INVALID_MEDIA_REFERENCE.
      await freshTarget(async (db, state) => {
        const hub = new UserHub(state, sourceEnv);
        await hub.bootstrap();
        const priorValid = await runBackup(backupConfig, db, sourceEnv, {
          kind: "daily",
          now: () => Date.parse("2026-12-27T02:00:00Z"),
        });
        await injectCorruptRef(db);

        let backupError: unknown;
        try {
          await runBackup(backupConfig, db, sourceEnv, {
            kind: "manual",
            now: () => Date.parse("2026-12-28T05:00:00Z"),
          });
        } catch (error) {
          backupError = error;
        }
        expect(backupError).toMatchObject({ code: "INVALID_MEDIA_REFERENCE", status: 409 });
        const backupErrText = JSON.stringify({
          code: (backupError as { code?: string }).code,
          message: (backupError as { message?: string }).message,
        });
        expect(backupErrText).not.toContain(sentinelKey);
        expect(backupErrText).not.toContain(sentinelMomentContent);
        expect(backupErrText).not.toContain("att_blank");
        expect(backupErrText).not.toContain("arev_blank");

        const status = await getBackupStatus(backupConfig, db, sourceEnv);
        expect(status.latest_verified?.id).toBe(priorValid.id);
        expect(status.last_attempt).toMatchObject({
          status: "failed",
          error_code: "INVALID_MEDIA_REFERENCE",
        });
        const statusText = JSON.stringify(status);
        expect(statusText).not.toContain(sentinelKey);
        expect(statusText).not.toContain(sentinelMomentContent);
      });

      // 2. Recovery reconcile stage: distinct error code RECOVERY_MEDIA_REFERENCE_INVALID, stays frozen,
      //    clears stale reconciliation, applies zero evidence mutations, and redacts identifiers/content.
      const ownerHub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
      await runInDurableObject(ownerHub, async (instance, state) => {
        await instance.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        await db.run(
          `INSERT INTO moments (id, content, happened_at, created_at, updated_at) VALUES ('mom_keep_on_fail', ?, 1, 1, 1)`,
          sentinelMomentContent,
        );
        await instance.freezeRecovery("def08_blank_ref_reconcile_drill");
        const stalePass = await instance.reconcileRecovery({
          audit_reference: "def08-before-blank-ref",
        });
        await injectCorruptRef(db);

        const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
        const origin = "https://localhost";
        const headers = {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin,
          "content-type": "application/json",
        };
        const reconcileRes = await worker.fetch(
          new Request(`${origin}/api/settings/security/recovery/reconcile`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              audit_reference: "def08-blank-ref-reconcile",
              deleted_moment_ids: ["mom_keep_on_fail"],
            }),
          }),
          bindings,
          createExecutionContext(),
        );
        expect(reconcileRes.status).toBe(409);
        const reconcileText = await reconcileRes.text();
        expect(reconcileText).not.toContain(sentinelKey);
        expect(reconcileText).not.toContain(sentinelMomentContent);
        expect(reconcileText).not.toContain("att_blank");
        expect(reconcileText).not.toContain("arev_blank");
        expect(reconcileText).not.toContain("mom_blank");
        expect(JSON.parse(reconcileText)).toMatchObject({
          error: { code: "RECOVERY_MEDIA_REFERENCE_INVALID" },
        });
        // Recovery failure stage code must remain distinct from backup failure stage code.
        expect(JSON.parse(reconcileText).error.code).not.toBe("INVALID_MEDIA_REFERENCE");

        // Evidence mutation must NOT have been applied when media reference validation failed.
        expect(
          await db.get<{ deleted_at: number | null }>(
            `SELECT deleted_at FROM moments WHERE id = 'mom_keep_on_fail'`,
          ),
        ).toEqual({ deleted_at: null });
        expect(await instance.getRecoveryStatus()).toMatchObject({
          frozen: true,
          reconciliation: null,
        });

        const unfreezeRes = await worker.fetch(
          new Request(`${origin}/api/settings/security/recovery/unfreeze`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              confirm_verified: true,
              reconciliation_id: stalePass.reconciliation_id,
            }),
          }),
          bindings,
          createExecutionContext(),
        );
        expect(unfreezeRes.status).toBe(409);
        expect(await instance.getRecoveryStatus()).toMatchObject({ frozen: true });
      });
    },
  );

  it("rejects non-string media reference values in moment_attachments, artifact_revisions, and bot_profile", () => {
    expect(() => collectMediaKeysFromTables({ moment_attachments: [{ r2_key: 42 }] })).toThrow(
      /备份引用解析失败/,
    );
    expect(() => collectMediaKeysFromTables({ artifact_revisions: [{ r2_key: {} }] })).toThrow(
      /备份引用解析失败/,
    );
    expect(() => collectMediaKeysFromTables({ bot_profile: [{ avatar_url: 123 }] })).toThrow(
      /备份引用解析失败/,
    );
  });
});
