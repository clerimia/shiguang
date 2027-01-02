import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import {
  decryptBackupPoint,
  getBackupStatus,
  runBackup,
  selectRetainedBackupIds,
  verifyBackupPoint,
  type BackupPointMeta,
} from "../src/durable/backup-coordinator";
import { getConfigRow, setConfig } from "../src/durable/repos/settings";

const backupConfig = { getConfigRow, setConfig };
const baseBindings = env as unknown as Env;

/** Minimal deterministic in-memory R2Bucket test double with optional fault injection. */
function createMemoryR2(options?: {
  onPut?: (key: string) => void;
  onDelete?: (key: string) => void;
}) {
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
    key: string,
    entry: { bytes: Uint8Array; contentType: string; etag: string },
  ) => ({
    key,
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

  const bucket = {
    store,
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
      opts?: R2PutOptions,
    ) {
      options?.onPut?.(key);
      const bytes = await toBytes(value);
      const contentType =
        (opts?.httpMetadata && !(opts.httpMetadata instanceof Headers)
          ? opts.httpMetadata.contentType
          : undefined) ?? "application/octet-stream";
      const etag = `"${bytes.byteLength}-${store.size + 1}"`;
      store.set(key, { bytes, contentType, etag });
      return makeObject(key, { bytes, contentType, etag }) as unknown as R2Object;
    },
    async get(key: string) {
      const entry = store.get(key);
      return entry ? (makeObject(key, entry) as unknown as R2ObjectBody) : null;
    },
    async head(key: string) {
      const entry = store.get(key);
      return entry
        ? ({
            key,
            size: entry.bytes.byteLength,
            httpEtag: entry.etag,
            httpMetadata: { contentType: entry.contentType },
          } as unknown as R2Object)
        : null;
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        options?.onDelete?.(key);
        store.delete(key);
      }
    },
    async list(opts?: R2ListOptions) {
      const prefix = opts?.prefix ?? "";
      const objects = [...store.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => ({
          key,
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
  };
  return bucket as unknown as R2Bucket & {
    store: Map<string, { bytes: Uint8Array; contentType: string; etag: string }>;
  };
}

const login = async (bindings: Env): Promise<string> => {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: bindings.APP_PASSCODE }),
    },
    bindings,
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("Ticket #31: Automated encrypted backup & isolated R2 backup bucket", () => {
  it("creates an encrypted, item-by-item verifiable recovery point with incremental dedupe and out-of-bucket keys", async () => {
    const media = createMemoryR2();
    const backup = createMemoryR2();
    const momentKey = "moments/owner/11111111-1111-4111-8111-111111111111.png";
    const artifactKey = "artifacts/art_demo/v1";
    const agentTempKey = "agent/tool-results/t1/r1/temp.txt";

    await media.put(momentKey, new TextEncoder().encode("synthetic-image-bytes"), {
      httpMetadata: { contentType: "image/png" },
    });
    await media.put(artifactKey, new TextEncoder().encode("synthetic-artifact-pdf"), {
      httpMetadata: { contentType: "application/pdf" },
    });
    await media.put(agentTempKey, new TextEncoder().encode("ephemeral-bot-workspace-scratch"), {
      httpMetadata: { contentType: "text/plain" },
    });

    const testEnv: Env = {
      ...baseBindings,
      APP_ENV: "production",
      APP_VERSION: "1.2.3",
      MEDIA: media,
      BACKUP_BUCKET: backup,
      DATA_ENCRYPTION_KEY: "backup-dek-v1-0123456789abcdef0123",
      DATA_ENCRYPTION_KEY_ID: "k1",
    };

    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        "mom_bkp_1",
        "SECRET_MOMENT_CONTENT_DO_NOT_LEAK",
        1766880000000,
        1766880000000,
        1766880000000,
      );
      await db.run(
        `INSERT INTO moment_attachments (id, moment_id, kind, r2_key, mime_type, size_bytes, created_at)
         VALUES (?, ?, 'image', ?, 'image/png', 21, ?)`,
        "att_bkp_1",
        "mom_bkp_1",
        momentKey,
        1766880000000,
      );
      await db.run(
        `INSERT INTO artifacts (id, title, type, mime_type, current_version, size_bytes, created_at, updated_at)
         VALUES (?, 'Backup Report', 'file', 'application/pdf', 1, 22, ?, ?)`,
        "art_demo",
        1766880000000,
        1766880000000,
      );
      await db.run(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, r2_key, size_bytes, created_at)
         VALUES (?, 'art_demo', 1, 'Backup Report', 'file', 'application/pdf', ?, 22, ?)`,
        "arev_demo_1",
        artifactKey,
        1766880000000,
      );

      // Run first daily backup
      const first = await runBackup(backupConfig, db, testEnv, {
        kind: "daily",
        now: () => Date.parse("2026-12-28T02:00:00Z"),
      });
      expect(first.status).toBe("verified");
      expect(first.kind).toBe("daily");
      expect(first.app_version).toBe("1.2.3");
      expect(first.business_schema_version).toBeGreaterThanOrEqual(1);
      expect(first.key_id).toBe("k1");
      expect(first.object_key_ids).toEqual(["k1"]);
      expect(first.object_count).toBe(2);
      expect(first.deduplicated_count).toBe(0);
      expect(first.verified_at).toBeTruthy();

      // Backup bucket MUST NOT contain encryption key, plaintext moment, or ephemeral agent/ files!
      for (const [key, entry] of backup.store.entries()) {
        const text = new TextDecoder().decode(entry.bytes);
        expect(text).not.toContain("SECRET_MOMENT_CONTENT_DO_NOT_LEAK");
        expect(text).not.toContain("synthetic-image-bytes");
        expect(text).not.toContain("synthetic-artifact-pdf");
        expect(text).not.toContain("backup-dek-v1");
        expect(text).not.toContain(agentTempKey);
        expect(key).not.toContain("agent/");
      }
      // Media bucket MUST NOT receive any backup files!
      for (const key of media.store.keys()) {
        expect(key.startsWith("manifests/")).toBe(false);
        expect(key.startsWith("snapshots/")).toBe(false);
        expect(key.startsWith("objects/")).toBe(false);
      }

      // Redacted status never echoes sensitive contents or keys
      const status = await getBackupStatus(backupConfig, db, testEnv);
      const statusJson = JSON.stringify(status);
      expect(status.configured).toBe(true);
      expect(status.latest_verified?.id).toBe(first.id);
      expect(statusJson).not.toContain("SECRET_MOMENT_CONTENT_DO_NOT_LEAK");
      expect(statusJson).not.toContain("backup-dek-v1");
      expect(statusJson).not.toContain(momentKey);

      // Idempotent retry on same daily key returns the SAME verified recovery point
      const retry = await runBackup(backupConfig, db, testEnv, {
        kind: "daily",
        now: () => Date.parse("2026-12-28T03:00:00Z"),
      });
      expect(retry.id).toBe(first.id);

      // Pre-release recovery point reuses identical media objects incrementally
      const preRelease = await runBackup(backupConfig, db, testEnv, {
        kind: "pre_release",
        idempotencyKey: "release-v1.2.4",
        now: () => Date.parse("2026-12-28T04:00:00Z"),
      });
      expect(preRelease.id).not.toBe(first.id);
      expect(preRelease.kind).toBe("pre_release");
      expect(preRelease.object_count).toBe(2);
      expect(preRelease.deduplicated_count).toBe(2);

      // Decrypt & verify item-by-item
      const decrypted = await decryptBackupPoint(backup, testEnv, first.id);
      expect(decrypted.manifest.verified_at).toBe(first.verified_at);
      expect(decrypted.manifest.business_schema_version).toBe(first.business_schema_version);
      expect(decrypted.manifest.objects).toHaveLength(2);
      expect(new TextDecoder().decode(decrypted.objects.get(momentKey)!)).toBe(
        "synthetic-image-bytes",
      );
      expect(new TextDecoder().decode(decrypted.objects.get(artifactKey)!)).toBe(
        "synthetic-artifact-pdf",
      );
      expect(decrypted.tables["moments"]?.some((row) => row.id === "mom_bkp_1")).toBe(true);

      // Wrong key cannot verify or decrypt
      const wrongEnv: Env = { ...testEnv, DATA_ENCRYPTION_KEY: "wrong-dek-000000000000000000" };
      const badVerify = await verifyBackupPoint(backupConfig, db, wrongEnv, first.id);
      expect(badVerify.ok).toBe(false);
      expect(badVerify.error_code).toBe("SECRET_DECRYPT_FAILED");
    });
  });

  it("never marks success on missing object, key mismatch, or interrupted upload while keeping latest valid recovery point readable", async () => {
    const media = createMemoryR2();
    let failOnSnapshot = false;
    const backup = createMemoryR2({
      onPut(key) {
        if (failOnSnapshot && key.startsWith("snapshots/")) {
          throw new Error("SIMULATED_R2_UPLOAD_ABORT");
        }
      },
    });
    const momentKey = "moments/owner/22222222-2222-4222-8222-222222222222.png";
    await media.put(momentKey, new TextEncoder().encode("img-ok"), {
      httpMetadata: { contentType: "image/png" },
    });

    const testEnv: Env = {
      ...baseBindings,
      APP_ENV: "production",
      MEDIA: media,
      BACKUP_BUCKET: backup,
      DATA_ENCRYPTION_KEY: "backup-dek-fault-test-0123456789abc",
      DATA_ENCRYPTION_KEY_ID: "k1",
    };

    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at) VALUES (?, 'ok', 1, 1, 1)`,
        "mom_ok",
      );
      await db.run(
        `INSERT INTO moment_attachments (id, moment_id, kind, r2_key, mime_type, size_bytes, created_at)
         VALUES ('att_ok', 'mom_ok', 'image', ?, 'image/png', 6, 1)`,
        momentKey,
      );

      // Baseline valid recovery point
      const valid = await runBackup(backupConfig, db, testEnv, {
        kind: "daily",
        now: () => Date.parse("2026-12-27T02:00:00Z"),
      });
      expect(valid.status).toBe("verified");

      // 1. Interrupted upload MUST fail and NOT replace latest_verified
      failOnSnapshot = true;
      await expect(
        runBackup(backupConfig, db, testEnv, {
          kind: "daily",
          now: () => Date.parse("2026-12-28T02:00:00Z"),
        }),
      ).rejects.toMatchObject({ code: "UPLOAD_FAILED" });
      failOnSnapshot = false;

      let status = await getBackupStatus(backupConfig, db, testEnv);
      expect(status.latest_verified?.id).toBe(valid.id);
      expect(status.last_attempt?.status).toBe("failed");
      expect(status.last_attempt?.error_code).toBe("UPLOAD_FAILED");

      // 2. Retry same day after transient outage succeeds idempotently
      const recovered = await runBackup(backupConfig, db, testEnv, {
        kind: "daily",
        now: () => Date.parse("2026-12-28T02:10:00Z"),
      });
      expect(recovered.status).toBe("verified");

      // 3. Missing referenced source object MUST fail and keep recovered point as latest_verified
      await media.delete(momentKey);
      await expect(
        runBackup(backupConfig, db, testEnv, {
          kind: "pre_release",
          idempotencyKey: "bad-release",
          now: () => Date.parse("2026-12-28T03:00:00Z"),
        }),
      ).rejects.toMatchObject({ code: "MISSING_SOURCE_OBJECT" });

      status = await getBackupStatus(backupConfig, db, testEnv);
      expect(status.latest_verified?.id).toBe(recovered.id);
      expect(status.last_attempt?.error_code).toBe("MISSING_SOURCE_OBJECT");

      // Latest valid recovery point remains fully decryptable & readable!
      const verified = await verifyBackupPoint(backupConfig, db, testEnv, recovered.id);
      expect(verified.ok).toBe(true);

      // 4. Rejects missing BACKUP_BUCKET or aliasing MEDIA as BACKUP_BUCKET
      await expect(
        runBackup(backupConfig, db, { ...testEnv, BACKUP_BUCKET: undefined }, { kind: "manual" }),
      ).rejects.toMatchObject({ code: "BACKUP_BUCKET_NOT_CONFIGURED" });
      await expect(
        runBackup(backupConfig, db, { ...testEnv, BACKUP_BUCKET: media }, { kind: "manual" }),
      ).rejects.toMatchObject({ code: "BACKUP_BUCKET_NOT_ISOLATED" });
    });
  });

  it("enforces 7 daily, 4 weekly, 3 monthly retention and GC deletes only unreferenced copies", async () => {
    // Pure retention selection across 120 daily points
    const points: BackupPointMeta[] = [];
    const start = Date.parse("2026-09-01T02:00:00Z");
    for (let day = 0; day < 120; day += 1) {
      const ts = start + day * 86_400_000;
      points.push({
        id: `bkp_day_${day}`,
        kind: "daily",
        idempotency_key: `daily:${new Date(ts).toISOString().slice(0, 10)}`,
        status: "verified",
        created_at: new Date(ts).toISOString(),
        verified_at: new Date(ts).toISOString(),
        app_version: "1.0.0",
        business_schema_version: 1,
        runtime_schema_version: 1,
        key_id: "k1",
        object_key_ids: ["k1"],
        manifest_key: `manifests/bkp_day_${day}.json.enc`,
        db_snapshot_key: `snapshots/bkp_day_${day}.db.enc`,
        object_keys: [],
        object_count: 0,
        deduplicated_count: 0,
        db_bytes: 100,
        total_bytes: 100,
        db_sha256: "abc",
        manifest_checksum: "def",
      });
    }
    const { keep, expire } = selectRetainedBackupIds(points);
    // Latest 7 daily + 4 distinct weeks + 3 distinct months (overlapping latest ones deduped)
    expect(keep.has("bkp_day_119")).toBe(true);
    expect(keep.size).toBeGreaterThanOrEqual(7);
    expect(keep.size).toBeLessThanOrEqual(14);
    expect(expire.length).toBe(120 - keep.size);

    // End-to-end GC: shared object survives while orphaned old object is deleted!
    const media = createMemoryR2();
    const backup = createMemoryR2();
    const sharedKey = "moments/owner/33333333-3333-4333-8333-333333333333.png";
    const oldOnlyKey = "moments/owner/44444444-4444-4444-8444-444444444444.png";
    await media.put(sharedKey, new TextEncoder().encode("shared-bytes"), {
      httpMetadata: { contentType: "image/png" },
    });
    await media.put(oldOnlyKey, new TextEncoder().encode("old-only-bytes"), {
      httpMetadata: { contentType: "image/png" },
    });

    const testEnv: Env = {
      ...baseBindings,
      APP_ENV: "production",
      MEDIA: media,
      BACKUP_BUCKET: backup,
      DATA_ENCRYPTION_KEY: "backup-dek-gc-test-0123456789abcdef",
      DATA_ENCRYPTION_KEY_ID: "k1",
    };

    const hub = getHub(baseBindings);
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at) VALUES ('m1', 'shared', 1, 1, 1)`,
      );
      await db.run(
        `INSERT INTO moment_attachments (id, moment_id, kind, r2_key, mime_type, size_bytes, created_at)
         VALUES ('a_shared', 'm1', 'image', ?, 'image/png', 12, 1)`,
        sharedKey,
      );
      await db.run(
        `INSERT INTO moment_attachments (id, moment_id, kind, r2_key, mime_type, size_bytes, created_at)
         VALUES ('a_old', 'm1', 'image', ?, 'image/png', 14, 1)`,
        oldOnlyKey,
      );

      // Day 1 (old month — will expire once 3 newer months exist)
      const oldPoint = await runBackup(backupConfig, db, testEnv, {
        kind: "daily",
        now: () => Date.parse("2026-01-01T02:00:00Z"),
      });
      const oldManifest = await decryptBackupPoint(backup, testEnv, oldPoint.id);
      const sharedBackupKey = oldManifest.manifest.objects.find(
        (o) => o.source_key === sharedKey,
      )!.backup_key;
      const oldOnlyBackupKey = oldManifest.manifest.objects.find(
        (o) => o.source_key === oldOnlyKey,
      )!.backup_key;

      // Remove oldOnlyKey from live DB and MEDIA so subsequent backups only reference sharedKey
      await db.run(`DELETE FROM moment_attachments WHERE id = 'a_old'`);
      await media.delete(oldOnlyKey);

      // Create 7 newer daily backups spanning 5 distinct weeks & 3 distinct months (Oct, Nov, Dec)
      // so the Jan recovery point exits all 7d / 4w / 3m retention buckets.
      for (const iso of [
        "2026-10-01T02:00:00Z",
        "2026-10-15T02:00:00Z",
        "2026-11-01T02:00:00Z",
        "2026-11-15T02:00:00Z",
        "2026-12-26T02:00:00Z",
        "2026-12-27T02:00:00Z",
        "2026-12-28T02:00:00Z",
      ]) {
        await runBackup(backupConfig, db, testEnv, {
          kind: "daily",
          now: () => Date.parse(iso),
        });
      }

      // Expired old-only object & snapshot are GC'd, shared object MUST survive!
      expect(backup.store.has(`manifests/${oldPoint.id}.json.enc`)).toBe(false);
      expect(backup.store.has(oldManifest.manifest.db_snapshot.object_key)).toBe(false);
      expect(backup.store.has(oldOnlyBackupKey)).toBe(false);
      expect(backup.store.has(sharedBackupKey)).toBe(true);
    });
  });

  it("protects backup status/trigger endpoints with owner auth and returns redacted metadata", async () => {
    expect((await app.request("/api/settings/security/backups", {}, baseBindings)).status).toBe(
      401,
    );
    const cookie = await login(baseBindings);
    const statusRes = await app.request(
      "/api/settings/security/backups",
      { headers: { cookie } },
      baseBindings,
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      configured: true,
      latest_verified: null,
      retention: { daily: 7, weekly: 4, monthly: 3 },
    });

    const triggerRes = await app.request(
      "/api/settings/security/backups",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "pre_release" }),
      },
      baseBindings,
    );
    expect(triggerRes.status).toBe(201);
    const point = await triggerRes.json();
    expect(point).toMatchObject({ kind: "pre_release", status: "verified" });
    expect(point).not.toHaveProperty("manifest");
    expect(point).not.toHaveProperty("db_snapshot");

    // Rejects invalid JSON and extra fields on trigger endpoint
    const badJsonRes = await app.request(
      "/api/settings/security/backups",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{bad",
      },
      baseBindings,
    );
    expect(badJsonRes.status).toBe(400);

    const extraFieldRes = await app.request(
      "/api/settings/security/backups",
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "manual", bucket: "override" }),
      },
      baseBindings,
    );
    expect(extraFieldRes.status).toBe(400);
  });

  it("wires Worker scheduled() cron handler independently of public CI and no-ops without BACKUP_BUCKET", async () => {
    const worker = (await import("../src/index")).default;
    const waitUntil = vi.fn();
    const ctx = { waitUntil } as unknown as ExecutionContext;
    const controller = { cron: "0 2 * * *", scheduledTime: Date.now() } as ScheduledController;

    // Without BACKUP_BUCKET, scheduled() is a safe no-op
    await worker.scheduled(controller, { ...baseBindings, BACKUP_BUCKET: undefined }, ctx);
    expect(waitUntil).not.toHaveBeenCalled();

    // With BACKUP_BUCKET bound, scheduled() schedules daily backup via ctx.waitUntil
    await worker.scheduled(controller, { ...baseBindings, BACKUP_BUCKET: createMemoryR2() }, ctx);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});
