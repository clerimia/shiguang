import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  SqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "../durable/sqlite";
import type { Env } from "../env";
import { ApiError } from "../lib/errors";
import { sha256Hex } from "../lib/secrets";
import { assertBackupBucket, decodeSnapshotCell, type SerializedSqliteSnapshot } from "./backup";

interface RestorePoint {
  manifest: {
    format: string;
    backup_id: string;
    business_schema_version: number;
    runtime_schema_version: number;
    db_snapshot: Pick<SerializedSqliteSnapshot, "table_counts">;
    objects: Array<{
      source_key: string;
      plaintext_bytes: number;
      plaintext_sha256: string;
      content_type: string;
    }>;
  };
  tables: SerializedSqliteSnapshot["tables"];
  objects: Map<string, Uint8Array>;
}

export interface RestorePersistencePort {
  decryptBackupPoint(bucket: R2Bucket, env: Env, backupId: string): Promise<RestorePoint>;
  readonly businessSchemaTable: string;
  readonly currentBusinessSchemaVersion: number;
  readonly runtimeSchemaTable: string;
  initializeSchema(db: SqliteDatabase): Promise<void>;
  rebuildMomentFts(tx: SqliteExecutor, id: string): Promise<void>;
}

const reservation = "shiguang_restore_in_progress";
const indexes = ["moment_fts", "memory_fts"];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const invalidSnapshot = () =>
  new ApiError(409, "RESTORE_SNAPSHOT_INVALID", "恢复点数据与目标结构不一致");
const nonemptyTarget = () =>
  new ApiError(409, "RESTORE_TARGET_NOT_EMPTY", "还原需要空白的隔离目标");

function bindCell(encoded: unknown): SqliteValue {
  const value = decodeSnapshotCell(encoded);
  if (value === null || typeof value === "string" || value instanceof Uint8Array) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw invalidSnapshot();
}

async function restoreRows(port: RestorePersistencePort, tx: SqliteExecutor, point: RestorePoint) {
  // Migration helpers already open transactions. Keep all DDL and row import under the outer transaction.
  const database: SqliteDatabase = Object.assign(Object.create(tx) as SqliteExecutor, {
    transaction: <T>(run: (executor: SqliteExecutor) => Promise<T>) => run(tx),
    close: async () => {},
  });
  await port.initializeSchema(database);
  await SqliteStorage.open(database, { prefix: "pi_" });
  await tx.run("PRAGMA defer_foreign_keys = ON");

  const tables = new Set(
    (await tx.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"))
      .map(({ name }) => name)
      .filter(
        (name) =>
          name !== reservation &&
          !name.startsWith("sqlite_") &&
          !name.startsWith("_cf_") &&
          !indexes.some((index) => name === index || name.startsWith(`${index}_`)),
      ),
  );
  for (const name of [
    ...Object.keys(point.tables),
    ...Object.keys(point.manifest.db_snapshot.table_counts),
  ]) {
    if (!tables.has(name) && !indexes.includes(name)) throw invalidSnapshot();
  }

  let rows = 0;
  for (const name of tables) {
    const records = point.tables[name];
    if (
      !Array.isArray(records) ||
      records.length !== point.manifest.db_snapshot.table_counts[name]
    ) {
      throw invalidSnapshot();
    }
    if (name === port.businessSchemaTable || name === port.runtimeSchemaTable) {
      const version =
        name === port.businessSchemaTable
          ? port.currentBusinessSchemaVersion
          : CURRENT_SQLITE_SCHEMA_VERSION;
      if (records.length !== 1 || records[0]?.singleton !== 1 || records[0]?.version !== version)
        throw invalidSnapshot();
      rows++;
      continue;
    }

    const table = quote(name);
    const columns = (await tx.all<{ name: string }>(`PRAGMA table_info(${table})`)).map(
      ({ name }) => name,
    );
    const insert = `INSERT INTO ${table} (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`;
    // The runtime migration creates one allocator row. The snapshot carries its durable sequence.
    if (name === "pi_durable_metadata") {
      if (records.length !== 1) throw invalidSnapshot();
      await tx.run(`DELETE FROM ${table}`);
    }
    for (const record of records) {
      if (name === "app_config" && record.key === "recovery_state") continue;
      if (
        Object.keys(record).length !== columns.length ||
        columns.some((column) => !Object.hasOwn(record, column))
      ) {
        throw invalidSnapshot();
      }
      await tx.run(insert, ...columns.map((column) => bindCell(record[column])));
      rows++;
    }
  }

  for (const { id } of await tx.all<{ id: string }>(
    "SELECT id FROM moments WHERE deleted_at IS NULL",
  )) {
    await port.rebuildMomentFts(tx, id);
  }
  await tx.run(
    "INSERT INTO memory_fts (path, title, content) SELECT path, title, content_md FROM memory_files",
  );
  if ((await tx.all("PRAGMA foreign_key_check")).length > 0) throw invalidSnapshot();
  return { tables: tables.size, rows };
}

/** Restore into a fresh offline SQLite store and dedicated empty MEDIA bucket in an isolated deployment. */
export async function restoreBackupPoint(
  port: RestorePersistencePort,
  db: SqliteDatabase,
  env: Env & { RECOVERY_MODE?: string },
  backupId: string,
): Promise<{ backupId: string; tables: number; rows: number; objects: number }> {
  if (env.RECOVERY_MODE !== "true") {
    throw new ApiError(409, "RECOVERY_FREEZE_REQUIRED", "还原前须启用外部恢复冻结");
  }
  const point = await port.decryptBackupPoint(assertBackupBucket(env), env, backupId);
  if (
    point.manifest.format !== "shiguang-backup-v1" ||
    point.manifest.backup_id !== backupId ||
    point.manifest.business_schema_version !== port.currentBusinessSchemaVersion ||
    point.manifest.runtime_schema_version !== CURRENT_SQLITE_SCHEMA_VERSION
  ) {
    throw new ApiError(409, "RESTORE_SCHEMA_MISMATCH", "请使用与恢复点结构版本匹配的程序还原");
  }
  if (point.manifest.objects.length !== point.objects.size) throw invalidSnapshot();
  for (const item of point.manifest.objects) {
    if (point.objects.get(item.source_key)?.byteLength !== item.plaintext_bytes)
      throw invalidSnapshot();
  }

  if ((await env.MEDIA.list({ limit: 1 })).objects.length > 0) throw nonemptyTarget();
  await db.transaction(async (tx) => {
    const occupied = await tx.get(`SELECT name FROM sqlite_master
      WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' LIMIT 1`);
    if (occupied) throw nonemptyTarget();
    await tx.run(`CREATE TABLE ${reservation} (backup_id TEXT NOT NULL)`);
    await tx.run(`INSERT INTO ${reservation} VALUES (?)`, backupId);
  });

  // R2 and SQLite cannot commit together. Keep a failed target reserved for inspection or disposal.
  for (const item of point.manifest.objects) {
    const bytes = point.objects.get(item.source_key)!;
    const put = await env.MEDIA.put(item.source_key, bytes, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: item.content_type },
    });
    if (!put) throw nonemptyTarget();
    const readback = await env.MEDIA.get(item.source_key);
    if (
      !readback ||
      readback.size !== item.plaintext_bytes ||
      readback.httpMetadata?.contentType !== item.content_type ||
      (await sha256Hex(new Uint8Array(await readback.arrayBuffer()))) !== item.plaintext_sha256
    ) {
      throw new ApiError(409, "RESTORE_MEDIA_VERIFICATION_FAILED", "还原目标中的媒体校验失败");
    }
  }

  const summary = await db.transaction(async (tx) => {
    const restored = await restoreRows(port, tx, point);
    await tx.run(`DROP TABLE ${reservation}`);
    return restored;
  });
  return { backupId, ...summary, objects: point.objects.size };
}
