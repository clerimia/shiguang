import type { SqliteDatabase, SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { base64UrlDecode, base64UrlEncode } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { KEY_ID_PATTERN, resolveDataKeyring, sha256Hex, type DataKeyEnv } from "../lib/secrets";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Binary envelope header: "SGB1\0" (5 bytes) + keyIdLen (1 byte) + keyId + iv (12 bytes) + GCM ciphertext. */
const MAGIC = new Uint8Array([0x53, 0x47, 0x42, 0x31, 0x00]); // "SGB1\0"
const IV_LENGTH = 12;
const GCM_TAG_MIN_LENGTH = 16;

export interface EncryptedBackupBlob {
  ciphertext: Uint8Array;
  keyId: string;
  plaintextSha256: string;
  ciphertextSha256: string;
  plaintextBytes: number;
  ciphertextBytes: number;
}

export interface DecryptedBackupBlob {
  plaintext: Uint8Array;
  keyId: string;
  plaintextSha256: string;
  ciphertextSha256: string;
}

export function assertBackupBucket(env: Pick<Env, "MEDIA" | "BACKUP_BUCKET">): R2Bucket {
  if (!env.BACKUP_BUCKET) {
    throw new ApiError(503, "BACKUP_BUCKET_NOT_CONFIGURED", "尚未绑定独立私有备份桶 BACKUP_BUCKET");
  }
  if (env.BACKUP_BUCKET === env.MEDIA) {
    throw new ApiError(
      500,
      "BACKUP_BUCKET_NOT_ISOLATED",
      "BACKUP_BUCKET 必须与主媒体桶 MEDIA 物理隔离",
    );
  }
  return env.BACKUP_BUCKET;
}

export function isBackupBucketIsolated(env: Pick<Env, "MEDIA" | "BACKUP_BUCKET">): boolean {
  return Boolean(env.BACKUP_BUCKET && env.BACKUP_BUCKET !== env.MEDIA);
}

async function deriveBackupKey(secret: string, keyId: string, usage: "encrypt" | "decrypt") {
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("shiguang:backup:v1"),
      info: encoder.encode(`shiguang:backup:${keyId}`),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

function envelopeAad(keyId: string, objectKey: string): Uint8Array {
  return encoder.encode(`backup:v1:${keyId}:${objectKey}`);
}

export function parseBackupEnvelope(
  bytes: Uint8Array,
): { keyId: string; iv: Uint8Array; payload: Uint8Array } | null {
  if (bytes.byteLength < MAGIC.byteLength + 1 + 1 + IV_LENGTH + GCM_TAG_MIN_LENGTH) return null;
  for (let i = 0; i < MAGIC.byteLength; i += 1) {
    if (bytes[i] !== MAGIC[i]) return null;
  }
  const keyIdLen = bytes[MAGIC.byteLength]!;
  if (keyIdLen < 1 || keyIdLen > 32) return null;
  const keyIdStart = MAGIC.byteLength + 1;
  const ivStart = keyIdStart + keyIdLen;
  const payloadStart = ivStart + IV_LENGTH;
  if (bytes.byteLength < payloadStart + GCM_TAG_MIN_LENGTH) return null;
  const keyId = decoder.decode(bytes.subarray(keyIdStart, ivStart));
  if (!KEY_ID_PATTERN.test(keyId)) return null;
  return {
    keyId,
    iv: bytes.slice(ivStart, payloadStart),
    payload: bytes.slice(payloadStart),
  };
}

export async function encryptBackupBytes(
  plaintext: Uint8Array,
  env: DataKeyEnv,
  objectKey: string,
): Promise<EncryptedBackupBlob> {
  const keyring = resolveDataKeyring(env);
  const keyId = keyring.activeKeyId;
  const secret = keyring.keys[keyId];
  if (!secret) {
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 DATA_ENCRYPTION_KEY");
  }
  const keyIdBytes = encoder.encode(keyId);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encryptedBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: envelopeAad(keyId, objectKey) },
    await deriveBackupKey(secret, keyId, "encrypt"),
    plaintext,
  );
  const payload = new Uint8Array(encryptedBuf);
  const out = new Uint8Array(
    MAGIC.byteLength + 1 + keyIdBytes.byteLength + iv.byteLength + payload.byteLength,
  );
  let offset = 0;
  out.set(MAGIC, offset);
  offset += MAGIC.byteLength;
  out[offset] = keyIdBytes.byteLength;
  offset += 1;
  out.set(keyIdBytes, offset);
  offset += keyIdBytes.byteLength;
  out.set(iv, offset);
  offset += iv.byteLength;
  out.set(payload, offset);

  const [plaintextSha256, ciphertextSha256] = await Promise.all([
    sha256Hex(plaintext),
    sha256Hex(out),
  ]);
  return {
    ciphertext: out,
    keyId,
    plaintextSha256,
    ciphertextSha256,
    plaintextBytes: plaintext.byteLength,
    ciphertextBytes: out.byteLength,
  };
}

export async function decryptBackupBytes(
  ciphertext: Uint8Array,
  env: DataKeyEnv,
  objectKey: string,
): Promise<DecryptedBackupBlob> {
  const keyring = resolveDataKeyring(env);
  const parsed = parseBackupEnvelope(ciphertext);
  if (!parsed) {
    throw new ApiError(409, "SECRET_DECRYPT_FAILED", "备份密文格式无效或已损坏");
  }
  const secret = keyring.keys[parsed.keyId];
  if (!secret) {
    throw new ApiError(409, "SECRET_DECRYPT_FAILED", "缺少解密该备份所需的历史密钥");
  }
  try {
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: parsed.iv, additionalData: envelopeAad(parsed.keyId, objectKey) },
      await deriveBackupKey(secret, parsed.keyId, "decrypt"),
      parsed.payload,
    );
    const plaintext = new Uint8Array(plainBuf);
    const [plaintextSha256, ciphertextSha256] = await Promise.all([
      sha256Hex(plaintext),
      sha256Hex(ciphertext),
    ]);
    return {
      plaintext,
      keyId: parsed.keyId,
      plaintextSha256,
      ciphertextSha256,
    };
  } catch {
    throw new ApiError(409, "SECRET_DECRYPT_FAILED", "备份密文无法解密，密钥不匹配或数据已损坏");
  }
}

export interface SerializedSqliteSnapshot {
  format: "shiguang-sqlite-snapshot-v1";
  captured_at: string;
  tables: Record<string, Array<Record<string, unknown>>>;
  table_counts: Record<string, number>;
  referenced_media_keys: string[];
}

function encodeCell(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __shiguang_blob_b64u: base64UrlEncode(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { __shiguang_blob_b64u: base64UrlEncode(new Uint8Array(value)) };
  }
  return value;
}

export function decodeSnapshotCell(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "__shiguang_blob_b64u" in value &&
    typeof (value as { __shiguang_blob_b64u: unknown }).__shiguang_blob_b64u === "string"
  ) {
    return base64UrlDecode((value as { __shiguang_blob_b64u: string }).__shiguang_blob_b64u);
  }
  return value;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function isFtsShadowTable(tableName: string, virtualTables: Set<string>): boolean {
  for (const vt of virtualTables) {
    if (
      tableName === vt ||
      tableName === `${vt}_data` ||
      tableName === `${vt}_idx` ||
      tableName === `${vt}_docsize` ||
      tableName === `${vt}_config` ||
      tableName === `${vt}_content`
    ) {
      return true;
    }
  }
  return false;
}

function collectMediaKeysFromTables(
  tables: Record<string, Array<Record<string, unknown>>>,
): string[] {
  const keys = new Set<string>();
  const addKey = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("agent/")) return;
    keys.add(trimmed);
  };

  for (const row of tables["moment_attachments"] ?? []) {
    addKey(row["r2_key"]);
  }
  for (const row of tables["artifact_revisions"] ?? []) {
    addKey(row["r2_key"]);
  }
  for (const row of tables["bot_profile"] ?? []) {
    const url = row["avatar_url"];
    if (typeof url === "string" && url.startsWith("/api/media/")) {
      addKey(url.slice("/api/media/".length));
    }
  }
  for (const row of tables["tasks"] ?? []) {
    const rawRefs = row["memory_import_attachment_refs_json"];
    if (typeof rawRefs !== "string" || !rawRefs.trim()) continue;
    try {
      const parsed = JSON.parse(rawRefs);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string") addKey(item);
          else if (item && typeof item === "object" && "r2_key" in item) {
            addKey((item as { r2_key: unknown }).r2_key);
          }
        }
      }
    } catch {
      // Ignore malformed historical ref array; schema guards prevent normal corruption.
    }
  }
  return [...keys].sort();
}

async function readSnapshotFromExecutor(
  tx: SqliteExecutor,
  capturedAtIso: string,
): Promise<SerializedSqliteSnapshot> {
  const allTables = await tx.all<{ name: string; sql: string | null }>(
    `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
  );
  const virtualTables = new Set<string>();
  for (const entry of allTables) {
    if (entry.sql?.toUpperCase().includes("VIRTUAL TABLE")) {
      virtualTables.add(entry.name);
    }
  }

  const tables: Record<string, Array<Record<string, unknown>>> = {};
  const tableCounts: Record<string, number> = {};

  for (const entry of allTables) {
    if (entry.name.startsWith("_cf_")) continue;
    if (isFtsShadowTable(entry.name, virtualTables)) continue;
    const rows = await tx.all<Record<string, unknown>>(`SELECT * FROM ${quoteIdent(entry.name)}`);
    const encodedRows = rows.map((row) => {
      const encoded: Record<string, unknown> = {};
      for (const [col, val] of Object.entries(row)) {
        encoded[col] = encodeCell(val);
      }
      return encoded;
    });
    tables[entry.name] = encodedRows;
    tableCounts[entry.name] = encodedRows.length;
  }

  const referencedMediaKeys = collectMediaKeysFromTables(tables);
  return {
    format: "shiguang-sqlite-snapshot-v1",
    captured_at: capturedAtIso,
    tables,
    table_counts: tableCounts,
    referenced_media_keys: referencedMediaKeys,
  };
}

export async function exportConsistentSqliteSnapshot(
  db: SqliteDatabase,
  capturedAtMs: number,
): Promise<SerializedSqliteSnapshot> {
  const capturedAtIso = new Date(capturedAtMs).toISOString();
  return db.transaction((tx) => readSnapshotFromExecutor(tx, capturedAtIso));
}

export async function computeCanonicalChecksum(value: unknown): Promise<string> {
  return sha256Hex(JSON.stringify(value));
}
