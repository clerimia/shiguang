import { newId, toIso } from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "../durable/sqlite";
import type { Env } from "../env";
import { constantTimeEqual } from "../lib/crypto";
import { ApiError, conflict } from "../lib/errors";
import {
  decryptSecret,
  encryptSecret,
  parseCiphertextEnvelope,
  resolveDataKeyring,
  type DataKeyring,
} from "../lib/secrets";

interface McpSecretRow {
  id: string;
  auth_header_enc: string | null;
}

export interface KeyRotationStore {
  getMcpServerRow(db: SqliteExecutor, id: string): Promise<McpSecretRow | null>;
  listMcpServerRows(db: SqliteExecutor): Promise<McpSecretRow[]>;
  getConfigRow(
    db: SqliteExecutor,
    key: string,
  ): Promise<{ value_json: string; updated_at: number } | null>;
  setConfig(
    db: SqliteExecutor,
    key: string,
    valueJson: string,
    encrypted: boolean,
    now: number,
  ): Promise<void>;
  compareAndSetConfig(
    tx: SqliteExecutor,
    key: string,
    expectedRaw: string,
    nextRaw: string,
    encrypted: boolean,
    now: number,
  ): Promise<boolean>;
}

const ROTATION_STATE_KEY = "data_key_rotation_state";

const APP_CONFIG_SECRET_SPECS = [
  { key: "model_config", fields: ["api_key_enc"] },
  { key: "search_config", fields: ["api_key_enc"] },
  {
    key: "feishu_config",
    fields: ["app_secret_enc", "verification_token_enc", "encrypt_key_enc"],
  },
  { key: "moment_capture_config", fields: ["token_enc"] },
] as const;

export interface EncryptionSlotStatus {
  slot: string;
  format: "v2" | "v1" | "unknown";
  key_id: string | null;
}

export interface RotationStateView {
  rotation_id: string;
  target_key_id: string;
  status: "in_progress" | "completed" | "failed";
  started_at: string;
  updated_at: string;
  completed_at: string | null;
  total_slots: number;
  rotated_count: number;
  already_current_count: number;
  verified_count: number;
  processed_slots: string[];
  remaining_key_ids: string[];
  old_keys_retirable: boolean;
  failed_slot: string | null;
  error: string | null;
}

export interface EncryptionKeyStatus {
  configured: boolean;
  active_key_id: string | null;
  known_key_ids: string[];
  using_dev_fallback: boolean;
  slots: EncryptionSlotStatus[];
  remaining_key_ids: string[];
  old_keys_retirable: boolean;
  rotation: RotationStateView | null;
}

interface StoredRotationState {
  rotation_id: string;
  target_key_id: string;
  status: "in_progress" | "completed" | "failed";
  started_at: number;
  updated_at: number;
  completed_at: number | null;
  total_slots: number;
  rotated_slots: string[];
  already_current_slots: string[];
  verified_slots: string[];
  processed_slots: string[];
  remaining_key_ids: string[];
  old_keys_retirable: boolean;
  failed_slot: string | null;
  error: string | null;
}

interface LiveSecretSlot {
  slot: string;
  ciphertext: string;
  kind: "app_config" | "mcp_server" | "machine_node";
  configKey?: string;
  field?: string;
  rowId?: string;
}

export interface RotateKeysOptions {
  now?: () => number;
  onBeforeSlotCommit?: (slot: string, index: number) => Promise<void> | void;
}

function slotMeta(slot: string, ciphertext: string): EncryptionSlotStatus {
  const envelope = parseCiphertextEnvelope(ciphertext);
  if (!envelope) return { slot, format: "unknown", key_id: null };
  return { slot, format: envelope.format, key_id: envelope.keyId };
}

function remainingKeyIdsFor(slots: EncryptionSlotStatus[], activeKeyId: string | null): string[] {
  if (!activeKeyId) return [];
  const remaining = new Set<string>();
  for (const s of slots) {
    if (s.format === "v2" && s.key_id && s.key_id !== activeKeyId) remaining.add(s.key_id);
    else if (s.format === "v1") remaining.add("v1");
    else if (s.format === "unknown") remaining.add("unknown");
  }
  return [...remaining].sort();
}

async function scanLiveSecretSlots(
  store: KeyRotationStore,
  db: SqliteExecutor,
): Promise<LiveSecretSlot[]> {
  const slots: LiveSecretSlot[] = [];

  for (const spec of APP_CONFIG_SECRET_SPECS) {
    const row = await store.getConfigRow(db, spec.key);
    if (!row) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.value_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    for (const field of spec.fields) {
      const value = parsed[field];
      if (typeof value === "string" && value.length > 0) {
        slots.push({
          slot: `app_config:${spec.key}.${field}`,
          ciphertext: value,
          kind: "app_config",
          configKey: spec.key,
          field,
        });
      }
    }
  }

  const mcpRows = await store.listMcpServerRows(db);
  for (const row of mcpRows) {
    if (typeof row.auth_header_enc === "string" && row.auth_header_enc.length > 0) {
      slots.push({
        slot: `mcp_servers:${row.id}.auth_header_enc`,
        ciphertext: row.auth_header_enc,
        kind: "mcp_server",
        rowId: row.id,
      });
    }
  }

  const machineRows = await db.all<{ id: string; token_enc: string | null }>(
    `SELECT id, token_enc FROM machine_nodes WHERE token_enc IS NOT NULL ORDER BY created_at ASC, id ASC`,
  );
  for (const row of machineRows) {
    if (typeof row.token_enc === "string" && row.token_enc.length > 0) {
      slots.push({
        slot: `machine_nodes:${row.id}.token_enc`,
        ciphertext: row.token_enc,
        kind: "machine_node",
        rowId: row.id,
      });
    }
  }

  return slots;
}

function toRotationView(state: StoredRotationState): RotationStateView {
  return {
    rotation_id: state.rotation_id,
    target_key_id: state.target_key_id,
    status: state.status,
    started_at: toIso(state.started_at)!,
    updated_at: toIso(state.updated_at)!,
    completed_at: toIso(state.completed_at),
    total_slots: state.total_slots,
    rotated_count: state.rotated_slots.length,
    already_current_count: state.already_current_slots.length,
    verified_count: state.verified_slots.length,
    processed_slots: [...state.processed_slots],
    remaining_key_ids: [...state.remaining_key_ids],
    old_keys_retirable: state.old_keys_retirable,
    failed_slot: state.failed_slot,
    error: state.error,
  };
}

async function readRotationState(
  store: KeyRotationStore,
  db: SqliteExecutor,
): Promise<StoredRotationState | null> {
  const row = await store.getConfigRow(db, ROTATION_STATE_KEY);
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as Partial<StoredRotationState>;
    if (
      !parsed ||
      typeof parsed.rotation_id !== "string" ||
      typeof parsed.target_key_id !== "string"
    ) {
      return null;
    }
    return {
      rotation_id: parsed.rotation_id,
      target_key_id: parsed.target_key_id,
      status:
        parsed.status === "completed" || parsed.status === "failed" ? parsed.status : "in_progress",
      started_at: typeof parsed.started_at === "number" ? parsed.started_at : row.updated_at,
      updated_at: typeof parsed.updated_at === "number" ? parsed.updated_at : row.updated_at,
      completed_at: typeof parsed.completed_at === "number" ? parsed.completed_at : null,
      total_slots: typeof parsed.total_slots === "number" ? parsed.total_slots : 0,
      rotated_slots: Array.isArray(parsed.rotated_slots) ? parsed.rotated_slots : [],
      already_current_slots: Array.isArray(parsed.already_current_slots)
        ? parsed.already_current_slots
        : [],
      verified_slots: Array.isArray(parsed.verified_slots) ? parsed.verified_slots : [],
      processed_slots: Array.isArray(parsed.processed_slots) ? parsed.processed_slots : [],
      remaining_key_ids: Array.isArray(parsed.remaining_key_ids) ? parsed.remaining_key_ids : [],
      old_keys_retirable: Boolean(parsed.old_keys_retirable),
      failed_slot: typeof parsed.failed_slot === "string" ? parsed.failed_slot : null,
      error: typeof parsed.error === "string" ? parsed.error : null,
    };
  } catch {
    return null;
  }
}

async function persistRotationState(
  store: KeyRotationStore,
  db: SqliteExecutor,
  state: StoredRotationState,
): Promise<void> {
  await store.setConfig(db, ROTATION_STATE_KEY, JSON.stringify(state), false, state.updated_at);
}

function safeRotationErrorCode(error: unknown): string {
  if (error instanceof ApiError) return error.code;
  return "ROTATION_INTERRUPTED";
}

export async function getEncryptionKeyStatus(
  store: KeyRotationStore,
  db: SqliteExecutor,
  env: Env,
): Promise<EncryptionKeyStatus> {
  let keyring: DataKeyring | null;
  try {
    keyring = resolveDataKeyring(env);
  } catch {
    keyring = null;
  }
  const liveSlots = await scanLiveSecretSlots(store, db);
  const slots = liveSlots.map((s) => slotMeta(s.slot, s.ciphertext));
  const activeKeyId = keyring?.activeKeyId ?? null;
  const remaining = remainingKeyIdsFor(slots, activeKeyId);
  const rotation = await readRotationState(store, db);
  return {
    configured: keyring !== null,
    active_key_id: activeKeyId,
    known_key_ids: keyring ? Object.keys(keyring.keys).sort() : [],
    using_dev_fallback: keyring?.usingDevFallback ?? false,
    slots,
    remaining_key_ids: remaining,
    old_keys_retirable:
      keyring !== null &&
      remaining.length === 0 &&
      (rotation === null ||
        (rotation.target_key_id === activeKeyId && rotation.status === "completed")),
    rotation: rotation ? toRotationView(rotation) : null,
  };
}

/**
 * Rotate all encrypted credentials in DO SQLite to the active DATA_ENCRYPTION_KEY version.
 * Supports interrupt/resume via persisted slot checkpoints in `data_key_rotation_state`,
 * immediate roundtrip verification before commit, and a final single-key post-rotation audit.
 */
export async function rotateDataEncryptionKeys(
  store: KeyRotationStore,
  db: SqliteDatabase,
  env: Env,
  options: RotateKeysOptions = {},
): Promise<RotationStateView> {
  const now = options.now ?? (() => Date.now());
  const keyring = resolveDataKeyring(env);
  const targetKeyId = keyring.activeKeyId;
  const targetSecret = keyring.keys[targetKeyId];
  if (!targetSecret) {
    throw new ApiError(500, "CONFIG_ERROR", "服务端尚未配置 DATA_ENCRYPTION_KEY");
  }
  const targetOnlyKeyring: DataKeyring = {
    activeKeyId: targetKeyId,
    keys: { [targetKeyId]: targetSecret },
    usingDevFallback: keyring.usingDevFallback,
  };

  const liveSlots = await scanLiveSecretSlots(store, db);
  const existing = await readRotationState(store, db);
  const resuming =
    existing !== null &&
    existing.target_key_id === targetKeyId &&
    (existing.status === "in_progress" || existing.status === "failed");

  const rotatedSet = new Set<string>(resuming ? existing.rotated_slots : []);
  const alreadyCurrentSet = new Set<string>();
  const verifiedSet = new Set<string>();
  const processedSet = new Set<string>();

  const state: StoredRotationState = {
    rotation_id: resuming ? existing.rotation_id : newId("krot"),
    target_key_id: targetKeyId,
    status: "in_progress",
    started_at: resuming ? existing.started_at : now(),
    updated_at: now(),
    completed_at: null,
    total_slots: liveSlots.length,
    rotated_slots: [...rotatedSet],
    already_current_slots: [],
    verified_slots: [],
    processed_slots: [],
    remaining_key_ids: remainingKeyIdsFor(
      liveSlots.map((s) => slotMeta(s.slot, s.ciphertext)),
      targetKeyId,
    ),
    old_keys_retirable: false,
    failed_slot: null,
    error: null,
  };

  await persistRotationState(store, db, state);

  let currentSlot: string | null = null;
  try {
    for (let index = 0; index < liveSlots.length; index += 1) {
      const item = liveSlots[index]!;
      currentSlot = item.slot;
      const envelope = parseCiphertextEnvelope(item.ciphertext);

      if (envelope?.format === "v2" && envelope.keyId === targetKeyId) {
        await decryptSecret(item.ciphertext, targetOnlyKeyring, { expectedKeyId: targetKeyId });
        alreadyCurrentSet.add(item.slot);
        verifiedSet.add(item.slot);
        processedSet.add(item.slot);
        state.already_current_slots = [...alreadyCurrentSet];
        state.verified_slots = [...verifiedSet];
        state.processed_slots = [...processedSet];
        state.updated_at = now();
        await persistRotationState(store, db, state);
        continue;
      }

      const plaintext = await decryptSecret(item.ciphertext, keyring);
      const reencrypted = await encryptSecret(plaintext, targetOnlyKeyring);
      const nextEnvelope = parseCiphertextEnvelope(reencrypted);
      if (!nextEnvelope || nextEnvelope.format !== "v2" || nextEnvelope.keyId !== targetKeyId) {
        throw new ApiError(500, "ROTATION_VERIFICATION_FAILED", "密钥轮换校验失败");
      }
      const verifiedPlaintext = await decryptSecret(reencrypted, targetOnlyKeyring, {
        expectedKeyId: targetKeyId,
      });
      if (!constantTimeEqual(verifiedPlaintext, plaintext)) {
        throw new ApiError(500, "ROTATION_VERIFICATION_FAILED", "密钥轮换重加密校验不匹配");
      }

      if (options.onBeforeSlotCommit) {
        await options.onBeforeSlotCommit(item.slot, index);
      }

      const commitTime = now();
      await db.transaction(async (tx) => {
        if (item.kind === "app_config" && item.configKey && item.field) {
          const row = await store.getConfigRow(tx, item.configKey);
          if (!row) throw conflict("配置已被移除，请重试轮换");
          const parsed = JSON.parse(row.value_json) as Record<string, unknown>;
          if (parsed[item.field] !== item.ciphertext) {
            throw conflict("配置在轮换期间已更新，请重试");
          }
          const updated = { ...parsed, [item.field]: reencrypted };
          const ok = await store.compareAndSetConfig(
            tx,
            item.configKey,
            row.value_json,
            JSON.stringify(updated),
            true,
            commitTime,
          );
          if (!ok) throw conflict("配置在轮换期间已更新，请重试");
        } else if (item.kind === "mcp_server" && item.rowId) {
          const row = await store.getMcpServerRow(tx, item.rowId);
          if (!row || row.auth_header_enc !== item.ciphertext) {
            throw conflict("MCP 凭据在轮换期间已更新，请重试");
          }
          const changed = await tx.runCounted(
            `UPDATE mcp_servers SET auth_header_enc = ?, updated_at = ? WHERE id = ? AND auth_header_enc = ?`,
            reencrypted,
            commitTime,
            item.rowId,
            item.ciphertext,
          );
          if (changed === 0) throw conflict("MCP 凭据在轮换期间已更新，请重试");
        } else if (item.kind === "machine_node" && item.rowId) {
          const changed = await tx.runCounted(
            `UPDATE machine_nodes SET token_enc = ?, updated_at = ? WHERE id = ? AND token_enc = ?`,
            reencrypted,
            commitTime,
            item.rowId,
            item.ciphertext,
          );
          if (changed === 0) throw conflict("设备凭据在轮换期间已更新，请重试");
        }

        rotatedSet.add(item.slot);
        verifiedSet.add(item.slot);
        processedSet.add(item.slot);
        state.rotated_slots = [...rotatedSet];
        state.already_current_slots = [...alreadyCurrentSet];
        state.verified_slots = [...verifiedSet];
        state.processed_slots = [...processedSet];
        state.updated_at = commitTime;
        await persistRotationState(store, tx, state);
      });
    }

    // Final full-database verification pass using ONLY the new active key.
    currentSlot = null;
    const postSlots = await scanLiveSecretSlots(store, db);
    const postMeta: EncryptionSlotStatus[] = [];
    for (const item of postSlots) {
      currentSlot = item.slot;
      await decryptSecret(item.ciphertext, targetOnlyKeyring, { expectedKeyId: targetKeyId });
      verifiedSet.add(item.slot);
      postMeta.push(slotMeta(item.slot, item.ciphertext));
    }

    const remaining = remainingKeyIdsFor(postMeta, targetKeyId);
    if (remaining.length > 0) {
      throw new ApiError(500, "ROTATION_VERIFICATION_FAILED", "仍有未完成轮换的加密字段");
    }

    const finishedAt = now();
    state.status = "completed";
    state.completed_at = finishedAt;
    state.updated_at = finishedAt;
    state.total_slots = postSlots.length;
    state.verified_slots = [...verifiedSet];
    state.remaining_key_ids = [];
    state.old_keys_retirable = true;
    state.failed_slot = null;
    state.error = null;
    await persistRotationState(store, db, state);
    return toRotationView(state);
  } catch (error) {
    const failedAt = now();
    const currentPostSlots = await scanLiveSecretSlots(store, db);
    state.status = "failed";
    state.updated_at = failedAt;
    state.failed_slot = currentSlot;
    state.error = safeRotationErrorCode(error);
    state.remaining_key_ids = remainingKeyIdsFor(
      currentPostSlots.map((s) => slotMeta(s.slot, s.ciphertext)),
      targetKeyId,
    );
    state.old_keys_retirable = false;
    await persistRotationState(store, db, state);
    throw error;
  }
}

export interface EncryptedBackupSnapshot {
  app_config?: Record<string, string>;
  mcp_servers?: Array<{ id: string; auth_header_enc?: string | null }>;
  machine_nodes?: Array<{ id: string; token_enc?: string | null }>;
}

export interface BackupSlotVerification {
  slot: string;
  format: "v2" | "v1" | "unknown";
  key_id: string | null;
  status: "ok" | "missing_key" | "decrypt_failed";
}

export interface BackupSlotDecrypted extends BackupSlotVerification {
  plaintext?: string;
}

function collectBackupSlots(
  snapshot: EncryptedBackupSnapshot,
): Array<{ slot: string; ciphertext: string }> {
  const entries: Array<{ slot: string; ciphertext: string }> = [];
  if (snapshot.app_config) {
    for (const spec of APP_CONFIG_SECRET_SPECS) {
      const raw = snapshot.app_config[spec.key];
      if (!raw) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      for (const field of spec.fields) {
        const value = parsed[field];
        if (typeof value === "string" && value.length > 0) {
          entries.push({ slot: `app_config:${spec.key}.${field}`, ciphertext: value });
        }
      }
    }
  }
  for (const row of snapshot.mcp_servers ?? []) {
    if (typeof row.auth_header_enc === "string" && row.auth_header_enc.length > 0) {
      entries.push({
        slot: `mcp_servers:${row.id}.auth_header_enc`,
        ciphertext: row.auth_header_enc,
      });
    }
  }
  for (const row of snapshot.machine_nodes ?? []) {
    if (typeof row.token_enc === "string" && row.token_enc.length > 0) {
      entries.push({
        slot: `machine_nodes:${row.id}.token_enc`,
        ciphertext: row.token_enc,
      });
    }
  }
  return entries;
}

/**
 * Decrypt a historical backup snapshot using offline key material without modifying live DB state.
 */
export async function decryptBackupSnapshot(
  snapshot: EncryptedBackupSnapshot,
  backupKeys: Record<string, string>,
  options: { legacySessionSecret?: string } = {},
): Promise<{ ok: boolean; entries: BackupSlotDecrypted[] }> {
  const keyIds = Object.keys(backupKeys);
  const activeKeyId = keyIds[0] ?? "offline";
  const keyring: DataKeyring = {
    activeKeyId,
    keys: { ...backupKeys },
    usingDevFallback: false,
  };

  const results: BackupSlotDecrypted[] = [];
  let allOk = true;
  for (const { slot, ciphertext } of collectBackupSlots(snapshot)) {
    const envelope = parseCiphertextEnvelope(ciphertext);
    if (!envelope) {
      allOk = false;
      results.push({ slot, format: "unknown", key_id: null, status: "decrypt_failed" });
      continue;
    }
    if (envelope.format === "v2" && (!envelope.keyId || !keyring.keys[envelope.keyId])) {
      allOk = false;
      results.push({ slot, format: "v2", key_id: envelope.keyId, status: "missing_key" });
      continue;
    }
    if (envelope.format === "v1" && !options.legacySessionSecret?.trim()) {
      allOk = false;
      results.push({ slot, format: "v1", key_id: null, status: "missing_key" });
      continue;
    }
    try {
      const plaintext = await decryptSecret(ciphertext, keyring, {
        legacySessionSecret: options.legacySessionSecret,
      });
      results.push({
        slot,
        format: envelope.format,
        key_id: envelope.keyId,
        status: "ok",
        plaintext,
      });
    } catch {
      allOk = false;
      results.push({
        slot,
        format: envelope.format,
        key_id: envelope.keyId,
        status: "decrypt_failed",
      });
    }
  }
  return { ok: allOk, entries: results };
}

/**
 * Safe verification variant that never returns plaintext secrets.
 */
export async function verifyBackupSnapshotDecryptable(
  snapshot: EncryptedBackupSnapshot,
  backupKeys: Record<string, string>,
  options: { legacySessionSecret?: string } = {},
): Promise<{ ok: boolean; entries: BackupSlotVerification[] }> {
  const { ok, entries } = await decryptBackupSnapshot(snapshot, backupKeys, options);
  return {
    ok,
    entries: entries.map(({ plaintext: _omit, ...meta }) => meta),
  };
}
