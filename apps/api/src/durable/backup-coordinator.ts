import { newId } from "@shiguang/shared";
import { readBusinessSchemaVersion, readRuntimeSchemaVersion } from "./migrations";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";
import type { Env } from "../env";
import { ApiError } from "../lib/errors";
import { localDateKey } from "../lib/time";
import {
  assertBackupBucket,
  computeCanonicalChecksum,
  decryptBackupBytes,
  encryptBackupBytes,
  exportConsistentSqliteSnapshot,
  isBackupBucketIsolated,
  parseBackupEnvelope,
  type SerializedSqliteSnapshot,
} from "../services/backup";

export interface BackupConfigPort {
  getConfigRow(db: SqliteExecutor, key: string): Promise<{ value_json: string } | null>;
  setConfig(
    db: SqliteExecutor,
    key: string,
    valueJson: string,
    encrypted: boolean,
    now: number,
  ): Promise<void>;
}

export const BACKUP_REGISTRY_KEY = "backup_registry_state";

export const BACKUP_RETENTION_POLICY = {
  daily: 7,
  weekly: 4,
  monthly: 3,
} as const;

export type BackupKind = "daily" | "pre_release" | "manual";

export interface BackupManifestObject {
  source_key: string;
  backup_key: string;
  content_type: string;
  plaintext_sha256: string;
  plaintext_bytes: number;
  ciphertext_sha256: string;
  ciphertext_bytes: number;
  key_id: string;
  deduplicated: boolean;
}

export interface BackupManifest {
  format: "shiguang-backup-v1";
  backup_id: string;
  kind: BackupKind;
  idempotency_key: string | null;
  created_at: string;
  verified_at: string | null;
  app_version: string;
  business_schema_version: number;
  runtime_schema_version: number;
  encryption: {
    format: "v1";
    key_id: string;
    object_key_ids: string[];
  };
  db_snapshot: {
    object_key: string;
    plaintext_sha256: string;
    plaintext_bytes: number;
    ciphertext_sha256: string;
    ciphertext_bytes: number;
    key_id: string;
    table_counts: Record<string, number>;
  };
  objects: BackupManifestObject[];
  manifest_checksum: string;
}

export interface BackupPointMeta {
  id: string;
  kind: BackupKind;
  idempotency_key: string | null;
  status: "verified";
  created_at: string;
  verified_at: string;
  app_version: string;
  business_schema_version: number;
  runtime_schema_version: number;
  key_id: string;
  object_key_ids: string[];
  manifest_key: string;
  db_snapshot_key: string;
  object_keys: string[];
  object_count: number;
  deduplicated_count: number;
  db_bytes: number;
  total_bytes: number;
  db_sha256: string;
  manifest_checksum: string;
}

/** Public redacted view (never exposes object paths, filenames, keys, or plaintext). */
export interface BackupPointSummary {
  id: string;
  kind: BackupKind;
  status: "verified";
  created_at: string;
  verified_at: string;
  app_version: string;
  business_schema_version: number;
  runtime_schema_version: number;
  key_id: string;
  object_key_ids: string[];
  object_count: number;
  deduplicated_count: number;
  db_bytes: number;
  total_bytes: number;
  db_sha256: string;
  manifest_checksum: string;
}

export interface BackupAttemptSummary {
  id: string;
  kind: BackupKind;
  status: "in_progress" | "verified" | "failed";
  started_at: string;
  finished_at: string | null;
  error_code: string | null;
}

export interface BackupStatusResponse {
  configured: boolean;
  latest_verified: BackupPointSummary | null;
  last_attempt: BackupAttemptSummary | null;
  points: BackupPointSummary[];
  retention: { daily: number; weekly: number; monthly: number };
}

export interface BackupVerifyResponse {
  ok: boolean;
  backup_id: string;
  verified_at: string | null;
  object_count: number;
  failed_items_count: number;
  error_code: string | null;
}

interface BackupRegistryState {
  latest_verified_id: string | null;
  last_attempt: BackupAttemptSummary | null;
  points: BackupPointMeta[];
}

export interface RunBackupOptions {
  kind?: BackupKind;
  idempotencyKey?: string;
  now?: () => number;
}

function toSummary(point: BackupPointMeta): BackupPointSummary {
  return {
    id: point.id,
    kind: point.kind,
    status: point.status,
    created_at: point.created_at,
    verified_at: point.verified_at,
    app_version: point.app_version,
    business_schema_version: point.business_schema_version,
    runtime_schema_version: point.runtime_schema_version,
    key_id: point.key_id,
    object_key_ids: [...point.object_key_ids],
    object_count: point.object_count,
    deduplicated_count: point.deduplicated_count,
    db_bytes: point.db_bytes,
    total_bytes: point.total_bytes,
    db_sha256: point.db_sha256,
    manifest_checksum: point.manifest_checksum,
  };
}

function isoWeekKey(date: Date): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcMonthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/**
 * Deterministic GFS retention selector: keeps the 7 most recent daily,
 * 4 most recent weekly, and 3 most recent monthly verified recovery points,
 * plus the explicitly designated latest verified recovery point.
 */
export function selectRetainedBackupIds(
  points: BackupPointMeta[],
  latestVerifiedId?: string | null,
): { keep: Set<string>; expire: BackupPointMeta[] } {
  const sorted = [...points].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id),
  );
  const keep = new Set<string>();
  const dailyBuckets = new Set<string>();
  const weeklyBuckets = new Set<string>();
  const monthlyBuckets = new Set<string>();

  if (latestVerifiedId && sorted.some((p) => p.id === latestVerifiedId)) {
    keep.add(latestVerifiedId);
  } else if (sorted[0]) {
    keep.add(sorted[0].id);
  }

  const dailyPoints = sorted.filter((p) => p.kind === "daily");
  const preReleasePoints = sorted.filter((p) => p.kind === "pre_release");

  for (const point of dailyPoints) {
    const dt = new Date(point.created_at);
    const dKey = utcDayKey(dt);
    const wKey = isoWeekKey(dt);
    const mKey = utcMonthKey(dt);

    if (dailyBuckets.size < BACKUP_RETENTION_POLICY.daily && !dailyBuckets.has(dKey)) {
      dailyBuckets.add(dKey);
      keep.add(point.id);
    }
    if (weeklyBuckets.size < BACKUP_RETENTION_POLICY.weekly && !weeklyBuckets.has(wKey)) {
      weeklyBuckets.add(wKey);
      keep.add(point.id);
    }
    if (monthlyBuckets.size < BACKUP_RETENTION_POLICY.monthly && !monthlyBuckets.has(mKey)) {
      monthlyBuckets.add(mKey);
      keep.add(point.id);
    }
  }

  // Retain the latest 3 pre-release recovery points without evicting same-day daily backups.
  for (const point of preReleasePoints.slice(0, 3)) {
    keep.add(point.id);
  }

  const expire = sorted.filter((p) => !keep.has(p.id));
  return { keep, expire };
}

async function readRegistry(
  config: BackupConfigPort,
  db: SqliteExecutor,
): Promise<BackupRegistryState> {
  const row = await config.getConfigRow(db, BACKUP_REGISTRY_KEY);
  if (!row) return { latest_verified_id: null, last_attempt: null, points: [] };
  try {
    const parsed = JSON.parse(row.value_json) as Partial<BackupRegistryState>;
    return {
      latest_verified_id:
        typeof parsed.latest_verified_id === "string" ? parsed.latest_verified_id : null,
      last_attempt: parsed.last_attempt ?? null,
      points: Array.isArray(parsed.points) ? parsed.points : [],
    };
  } catch {
    return { latest_verified_id: null, last_attempt: null, points: [] };
  }
}

async function writeRegistry(
  config: BackupConfigPort,
  db: SqliteExecutor,
  state: BackupRegistryState,
  nowMs: number,
): Promise<void> {
  await config.setConfig(db, BACKUP_REGISTRY_KEY, JSON.stringify(state), false, nowMs);
}

function safeBackupErrorCode(error: unknown): string {
  if (error instanceof ApiError) return error.code;
  return "UPLOAD_FAILED";
}

function manifestPayloadWithoutChecksum(
  manifest: Omit<BackupManifest, "manifest_checksum">,
): Omit<BackupManifest, "manifest_checksum"> {
  return {
    format: manifest.format,
    backup_id: manifest.backup_id,
    kind: manifest.kind,
    idempotency_key: manifest.idempotency_key,
    created_at: manifest.created_at,
    verified_at: manifest.verified_at,
    app_version: manifest.app_version,
    business_schema_version: manifest.business_schema_version,
    runtime_schema_version: manifest.runtime_schema_version,
    encryption: manifest.encryption,
    db_snapshot: manifest.db_snapshot,
    objects: manifest.objects,
  };
}

async function sha256HexLocal(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function r2GetBytes(bucket: R2Bucket, key: string): Promise<Uint8Array | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  return new Uint8Array(await obj.arrayBuffer());
}

async function runBackupGc(
  backupBucket: R2Bucket,
  retainedPoints: BackupPointMeta[],
  expiredPoints: BackupPointMeta[],
): Promise<void> {
  if (expiredPoints.length === 0) return;

  const referencedKeys = new Set<string>();
  for (const point of retainedPoints) {
    referencedKeys.add(point.manifest_key);
    referencedKeys.add(point.db_snapshot_key);
    for (const objKey of point.object_keys) referencedKeys.add(objKey);
  }

  const candidateDeletes = new Set<string>();
  for (const expired of expiredPoints) {
    if (!referencedKeys.has(expired.manifest_key)) candidateDeletes.add(expired.manifest_key);
    if (!referencedKeys.has(expired.db_snapshot_key)) candidateDeletes.add(expired.db_snapshot_key);
    for (const objKey of expired.object_keys) {
      if (!referencedKeys.has(objKey)) candidateDeletes.add(objKey);
    }
  }

  for (const key of candidateDeletes) {
    try {
      await backupBucket.delete(key);
    } catch {
      // Deletion failures are safe to retry on next GC pass; retained points stay untouched.
    }
  }
}

export async function getBackupStatus(
  config: BackupConfigPort,
  db: SqliteExecutor,
  env: Env,
): Promise<BackupStatusResponse> {
  const registry = await readRegistry(config, db);
  const latest =
    (registry.latest_verified_id
      ? registry.points.find((p) => p.id === registry.latest_verified_id)
      : undefined) ?? null;
  return {
    configured: isBackupBucketIsolated(env),
    latest_verified: latest ? toSummary(latest) : null,
    last_attempt: registry.last_attempt,
    points: registry.points.map(toSummary),
    retention: { ...BACKUP_RETENTION_POLICY },
  };
}

export async function decryptBackupPoint(
  backupBucket: R2Bucket,
  env: Env,
  backupId: string,
): Promise<{
  manifest: BackupManifest;
  tables: Record<string, Array<Record<string, unknown>>>;
  objects: Map<string, Uint8Array>;
}> {
  const manifestKey = `manifests/${backupId}.json.enc`;
  const manifestEnc = await r2GetBytes(backupBucket, manifestKey);
  if (!manifestEnc) {
    throw new ApiError(404, "BACKUP_NOT_FOUND", "恢复点清单不存在");
  }
  const decryptedManifest = await decryptBackupBytes(manifestEnc, env, manifestKey);
  const manifest = JSON.parse(
    new TextDecoder().decode(decryptedManifest.plaintext),
  ) as BackupManifest;
  const { manifest_checksum, ...rest } = manifest;
  const expectedChecksum = await computeCanonicalChecksum(manifestPayloadWithoutChecksum(rest));
  if (manifest_checksum !== expectedChecksum) {
    throw new ApiError(409, "VERIFICATION_FAILED", "恢复点清单校验失败");
  }

  const dbEnc = await r2GetBytes(backupBucket, manifest.db_snapshot.object_key);
  if (!dbEnc) {
    throw new ApiError(409, "VERIFICATION_FAILED", "恢复点数据库快照缺失");
  }
  const decryptedDb = await decryptBackupBytes(dbEnc, env, manifest.db_snapshot.object_key);
  if (
    decryptedDb.ciphertextSha256 !== manifest.db_snapshot.ciphertext_sha256 ||
    decryptedDb.plaintextSha256 !== manifest.db_snapshot.plaintext_sha256
  ) {
    throw new ApiError(409, "VERIFICATION_FAILED", "数据库快照校验和不匹配");
  }
  const snapshot = JSON.parse(
    new TextDecoder().decode(decryptedDb.plaintext),
  ) as SerializedSqliteSnapshot;

  const objects = new Map<string, Uint8Array>();
  for (const item of manifest.objects) {
    const objEnc = await r2GetBytes(backupBucket, item.backup_key);
    if (!objEnc) {
      throw new ApiError(409, "VERIFICATION_FAILED", "恢复点增量对象缺失");
    }
    const decryptedObj = await decryptBackupBytes(objEnc, env, item.backup_key);
    if (
      decryptedObj.ciphertextSha256 !== item.ciphertext_sha256 ||
      decryptedObj.plaintextSha256 !== item.plaintext_sha256
    ) {
      throw new ApiError(409, "VERIFICATION_FAILED", "恢复点增量对象校验和不匹配");
    }
    objects.set(item.source_key, decryptedObj.plaintext);
  }

  return { manifest, tables: snapshot.tables, objects };
}

export async function verifyBackupPoint(
  config: BackupConfigPort,
  db: SqliteExecutor,
  env: Env,
  backupId: string,
  now = () => Date.now(),
): Promise<BackupVerifyResponse> {
  try {
    const backupBucket = assertBackupBucket(env);
    const decrypted = await decryptBackupPoint(backupBucket, env, backupId);
    const verifiedAt = new Date(now()).toISOString();
    const registry = await readRegistry(config, db);
    const target = registry.points.find((p) => p.id === backupId);
    if (target) {
      target.verified_at = verifiedAt;
      await writeRegistry(config, db, registry, now());
    }
    return {
      ok: true,
      backup_id: backupId,
      verified_at: verifiedAt,
      object_count: decrypted.manifest.objects.length,
      failed_items_count: 0,
      error_code: null,
    };
  } catch (error) {
    return {
      ok: false,
      backup_id: backupId,
      verified_at: null,
      object_count: 0,
      failed_items_count: 1,
      error_code: safeBackupErrorCode(error),
    };
  }
}

// Each UserHub owns one database handle. Serialize publication and GC together so a second
// backup cannot replace shared ciphertext or collect objects while a manifest is being written.
const backupQueues = new WeakMap<SqliteDatabase, Promise<void>>();

export async function runBackup(
  config: BackupConfigPort,
  db: SqliteDatabase,
  env: Env,
  options: RunBackupOptions = {},
): Promise<BackupPointSummary> {
  const previous = backupQueues.get(db);
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  backupQueues.set(db, tail);
  try {
    if (previous) await previous;
    return await createBackupPoint(config, db, env, options);
  } finally {
    release();
    if (backupQueues.get(db) === tail) backupQueues.delete(db);
  }
}

async function createBackupPoint(
  config: BackupConfigPort,
  db: SqliteDatabase,
  env: Env,
  options: RunBackupOptions,
): Promise<BackupPointSummary> {
  const now = options.now ?? (() => Date.now());
  const kind: BackupKind = options.kind ?? "manual";
  const startedAtMs = now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const backupId = newId("bkp");
  const tz = env.TIMEZONE ?? "Asia/Shanghai";
  const idempotencyKey =
    options.idempotencyKey?.trim() ||
    (kind === "daily" ? `daily:${localDateKey(tz, startedAtMs)}` : null);

  const registry = await readRegistry(config, db);
  if (idempotencyKey) {
    const existing = registry.points.find(
      (p) => p.idempotency_key === idempotencyKey && p.status === "verified",
    );
    if (existing) return toSummary(existing);
  }

  const recordFailure = async (code: string) => {
    const current = await readRegistry(config, db);
    current.last_attempt = {
      id: backupId,
      kind,
      status: "failed",
      started_at: startedAtIso,
      finished_at: new Date(now()).toISOString(),
      error_code: code,
    };
    await writeRegistry(config, db, current, now());
  };

  let backupBucket: R2Bucket;
  try {
    backupBucket = assertBackupBucket(env);
  } catch (error) {
    await recordFailure(safeBackupErrorCode(error));
    throw error;
  }

  registry.last_attempt = {
    id: backupId,
    kind,
    status: "in_progress",
    started_at: startedAtIso,
    finished_at: null,
    error_code: null,
  };
  await writeRegistry(config, db, registry, startedAtMs);

  try {
    // 1. Consistent SQLite snapshot + schema versions
    const [snapshot, businessSchemaVersion, runtimeSchemaVersion] = await Promise.all([
      exportConsistentSqliteSnapshot(db, startedAtMs),
      readBusinessSchemaVersion(db),
      readRuntimeSchemaVersion(db),
    ]);

    // 2. Encrypt & upload DB snapshot
    const snapshotKey = `snapshots/${backupId}.db.enc`;
    const snapshotPlain = new TextEncoder().encode(JSON.stringify(snapshot));
    const snapshotEnc = await encryptBackupBytes(snapshotPlain, env, snapshotKey);
    try {
      await backupBucket.put(snapshotKey, snapshotEnc.ciphertext, {
        httpMetadata: { contentType: "application/octet-stream" },
      });
    } catch {
      throw new ApiError(503, "UPLOAD_FAILED", "数据库快照上传失败");
    }

    // 3. Incrementally encrypt & upload referenced persistent MEDIA objects
    const manifestObjects: BackupManifestObject[] = [];
    const objectKeyIds = new Set<string>([snapshotEnc.keyId]);
    let deduplicatedCount = 0;

    for (const sourceKey of snapshot.referenced_media_keys) {
      const mediaObj = await env.MEDIA.get(sourceKey);
      if (!mediaObj) {
        throw new ApiError(409, "MISSING_SOURCE_OBJECT", "引用的媒体对象缺失，已中止备份");
      }
      const plainBytes = new Uint8Array(await mediaObj.arrayBuffer());
      const contentType = mediaObj.httpMetadata?.contentType ?? "application/octet-stream";
      const plaintextSha256 = await sha256HexLocal(plainBytes);
      const backupKey = `objects/${snapshotEnc.keyId}/${plaintextSha256}.enc`;

      const existingEnc = await r2GetBytes(backupBucket, backupKey);
      if (existingEnc && parseBackupEnvelope(existingEnc)?.keyId === snapshotEnc.keyId) {
        const verifiedExisting = await decryptBackupBytes(existingEnc, env, backupKey);
        if (verifiedExisting.plaintextSha256 === plaintextSha256) {
          deduplicatedCount += 1;
          objectKeyIds.add(verifiedExisting.keyId);
          manifestObjects.push({
            source_key: sourceKey,
            backup_key: backupKey,
            content_type: contentType,
            plaintext_sha256: plaintextSha256,
            plaintext_bytes: plainBytes.byteLength,
            ciphertext_sha256: verifiedExisting.ciphertextSha256,
            ciphertext_bytes: existingEnc.byteLength,
            key_id: verifiedExisting.keyId,
            deduplicated: true,
          });
          continue;
        }
      }

      const encryptedObj = await encryptBackupBytes(plainBytes, env, backupKey);
      try {
        await backupBucket.put(backupKey, encryptedObj.ciphertext, {
          httpMetadata: { contentType: "application/octet-stream" },
        });
      } catch {
        throw new ApiError(503, "UPLOAD_FAILED", "增量媒体对象上传失败");
      }
      objectKeyIds.add(encryptedObj.keyId);
      manifestObjects.push({
        source_key: sourceKey,
        backup_key: backupKey,
        content_type: contentType,
        plaintext_sha256: encryptedObj.plaintextSha256,
        plaintext_bytes: encryptedObj.plaintextBytes,
        ciphertext_sha256: encryptedObj.ciphertextSha256,
        ciphertext_bytes: encryptedObj.ciphertextBytes,
        key_id: encryptedObj.keyId,
        deduplicated: false,
      });
    }

    // 4. Verify snapshot + every incremental object from BACKUP_BUCKET before finalizing manifest
    const readbackDbEnc = await r2GetBytes(backupBucket, snapshotKey);
    if (!readbackDbEnc) {
      throw new ApiError(409, "VERIFICATION_FAILED", "数据库快照回读失败");
    }
    const readbackDb = await decryptBackupBytes(readbackDbEnc, env, snapshotKey);
    if (
      readbackDb.ciphertextSha256 !== snapshotEnc.ciphertextSha256 ||
      readbackDb.plaintextSha256 !== snapshotEnc.plaintextSha256
    ) {
      throw new ApiError(409, "VERIFICATION_FAILED", "数据库快照回读校验和不匹配");
    }
    for (const item of manifestObjects) {
      const readbackObjEnc = await r2GetBytes(backupBucket, item.backup_key);
      if (!readbackObjEnc) {
        throw new ApiError(409, "VERIFICATION_FAILED", "增量媒体对象回读失败");
      }
      const readbackObj = await decryptBackupBytes(readbackObjEnc, env, item.backup_key);
      if (
        readbackObj.ciphertextSha256 !== item.ciphertext_sha256 ||
        readbackObj.plaintextSha256 !== item.plaintext_sha256
      ) {
        throw new ApiError(409, "VERIFICATION_FAILED", "增量媒体对象回读校验和不匹配");
      }
    }

    // 5. Write encrypted manifest with verified_at, then read back & verify checksum
    const verifiedAtMs = now();
    const verifiedAtIso = new Date(verifiedAtMs).toISOString();
    const manifestKey = `manifests/${backupId}.json.enc`;
    const draftManifest: Omit<BackupManifest, "manifest_checksum"> = {
      format: "shiguang-backup-v1",
      backup_id: backupId,
      kind,
      idempotency_key: idempotencyKey,
      created_at: startedAtIso,
      verified_at: verifiedAtIso,
      app_version: env.APP_VERSION?.trim() || "0.0.0",
      business_schema_version: businessSchemaVersion,
      runtime_schema_version: runtimeSchemaVersion,
      encryption: {
        format: "v1",
        key_id: snapshotEnc.keyId,
        object_key_ids: [...objectKeyIds].sort(),
      },
      db_snapshot: {
        object_key: snapshotKey,
        plaintext_sha256: snapshotEnc.plaintextSha256,
        plaintext_bytes: snapshotEnc.plaintextBytes,
        ciphertext_sha256: snapshotEnc.ciphertextSha256,
        ciphertext_bytes: snapshotEnc.ciphertextBytes,
        key_id: snapshotEnc.keyId,
        table_counts: snapshot.table_counts,
      },
      objects: manifestObjects,
    };
    const manifestChecksum = await computeCanonicalChecksum(draftManifest);
    const fullManifest: BackupManifest = {
      ...draftManifest,
      manifest_checksum: manifestChecksum,
    };
    const manifestEnc = await encryptBackupBytes(
      new TextEncoder().encode(JSON.stringify(fullManifest)),
      env,
      manifestKey,
    );
    try {
      await backupBucket.put(manifestKey, manifestEnc.ciphertext, {
        httpMetadata: { contentType: "application/octet-stream" },
      });
    } catch {
      throw new ApiError(503, "UPLOAD_FAILED", "恢复点清单上传失败");
    }

    const readbackManifestEnc = await r2GetBytes(backupBucket, manifestKey);
    if (!readbackManifestEnc) {
      throw new ApiError(409, "VERIFICATION_FAILED", "恢复点清单回读失败");
    }
    const readbackManifest = await decryptBackupBytes(readbackManifestEnc, env, manifestKey);
    const parsedManifest = JSON.parse(
      new TextDecoder().decode(readbackManifest.plaintext),
    ) as BackupManifest;
    const { manifest_checksum: parsedChecksum, ...parsedRest } = parsedManifest;
    if (
      parsedChecksum !== manifestChecksum ||
      (await computeCanonicalChecksum(manifestPayloadWithoutChecksum(parsedRest))) !==
        parsedChecksum
    ) {
      throw new ApiError(409, "VERIFICATION_FAILED", "恢复点清单回读校验失败");
    }

    const totalBytes =
      snapshotEnc.ciphertextBytes +
      manifestObjects.reduce((sum, item) => sum + item.ciphertext_bytes, 0);

    const meta: BackupPointMeta = {
      id: backupId,
      kind,
      idempotency_key: idempotencyKey,
      status: "verified",
      created_at: startedAtIso,
      verified_at: verifiedAtIso,
      app_version: fullManifest.app_version,
      business_schema_version: businessSchemaVersion,
      runtime_schema_version: runtimeSchemaVersion,
      key_id: snapshotEnc.keyId,
      object_key_ids: fullManifest.encryption.object_key_ids,
      manifest_key: manifestKey,
      db_snapshot_key: snapshotKey,
      object_keys: manifestObjects.map((o) => o.backup_key),
      object_count: manifestObjects.length,
      deduplicated_count: deduplicatedCount,
      db_bytes: snapshotEnc.ciphertextBytes,
      total_bytes: totalBytes,
      db_sha256: snapshotEnc.plaintextSha256,
      manifest_checksum: manifestChecksum,
    };

    const freshRegistry = await readRegistry(config, db);
    const allPoints = [...freshRegistry.points, meta];
    const { keep, expire } = selectRetainedBackupIds(allPoints, meta.id);
    const retainedPoints = allPoints.filter((p) => keep.has(p.id));

    freshRegistry.latest_verified_id = meta.id;
    freshRegistry.points = retainedPoints.sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    );
    freshRegistry.last_attempt = {
      id: backupId,
      kind,
      status: "verified",
      started_at: startedAtIso,
      finished_at: verifiedAtIso,
      error_code: null,
    };
    await writeRegistry(config, db, freshRegistry, verifiedAtMs);

    // 6. Reference-counted GC deletes ONLY unreferenced expired backup copies
    await runBackupGc(backupBucket, retainedPoints, expire);

    return toSummary(meta);
  } catch (error) {
    await recordFailure(safeBackupErrorCode(error));
    throw error;
  }
}
