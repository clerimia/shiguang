import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { getBackupStatus, BACKUP_REGISTRY_KEY } from "../src/durable/backup-coordinator";
import {
  freezeRecoveryMode,
  getRecoveryEpoch,
  reconcileRecoverySnapshot,
  unfreezeRecoveryMode,
  type RecoveryModePorts,
} from "../src/durable/recovery-mode";
import type { SqliteDatabase, SqliteExecutor } from "../src/durable/sqlite";
import type { Env } from "../src/env";
import { encryptSecret } from "../src/lib/secrets";
import { rotateDataEncryptionKeys, type KeyRotationStore } from "../src/services/key-rotation";
import { restoreBackupPoint, type RestorePersistencePort } from "../src/services/recovery";

const bindings = env as unknown as Env;

function emptyDatabase() {
  const tx: SqliteExecutor = {
    all: async () => [],
    run: vi.fn(),
    runCounted: async () => 0,
    get: vi.fn(),
    exec: vi.fn(),
  };
  const db: SqliteDatabase = {
    ...tx,
    close: vi.fn(),
    transaction: (run) => run(tx),
  };
  return { db, tx };
}

it("BackupConfigPort 读取空登记时不写入", async () => {
  const { db } = emptyDatabase();
  const config = { getConfigRow: vi.fn().mockResolvedValue(null), setConfig: vi.fn() };
  expect((await getBackupStatus(config, db, bindings)).points).toEqual([]);
  expect(config.getConfigRow).toHaveBeenCalledWith(db, BACKUP_REGISTRY_KEY);
  expect(config.setConfig).not.toHaveBeenCalled();
});

it("RestorePersistencePort 在冻结前拒绝解密，按注入的目标版本校验后才占用空库", async () => {
  const { db } = emptyDatabase();
  const target = {
    ...bindings,
    BACKUP_BUCKET: {} as R2Bucket,
    MEDIA: { list: vi.fn().mockResolvedValue({ objects: [] }) } as unknown as R2Bucket,
  };
  const port = {
    businessSchemaTable: "business_version",
    runtimeSchemaTable: "runtime_version",
    currentBusinessSchemaVersion: 42,
    decryptBackupPoint: vi.fn<RestorePersistencePort["decryptBackupPoint"]>().mockResolvedValue({
      manifest: {
        format: "shiguang-backup-v1",
        backup_id: "point",
        business_schema_version: 41,
        runtime_schema_version: CURRENT_SQLITE_SCHEMA_VERSION,
        db_snapshot: { table_counts: {} },
        objects: [],
      },
      tables: {},
      objects: new Map(),
    }),
    initializeSchema: vi.fn().mockRejectedValue(new Error("schema failure")),
    rebuildMomentFts: vi.fn(),
  } satisfies RestorePersistencePort;
  await expect(
    restoreBackupPoint(port, db, { ...target, RECOVERY_MODE: "false" }, "point"),
  ).rejects.toMatchObject({ code: "RECOVERY_FREEZE_REQUIRED" });
  expect(port.decryptBackupPoint).not.toHaveBeenCalled();
  const frozen = { ...target, RECOVERY_MODE: "true" };
  await expect(restoreBackupPoint(port, db, frozen, "point")).rejects.toMatchObject({
    code: "RESTORE_SCHEMA_MISMATCH",
  });
  expect(port.decryptBackupPoint).toHaveBeenCalledWith(target.BACKUP_BUCKET, frozen, "point");
  expect(db.get).not.toHaveBeenCalled();
  expect(db.run).not.toHaveBeenCalled();
  expect(target.MEDIA.list).not.toHaveBeenCalled();
  await expect(
    restoreBackupPoint({ ...port, currentBusinessSchemaVersion: 41 }, db, frozen, "point"),
  ).rejects.toThrow("schema failure");
  expect(port.initializeSchema).toHaveBeenCalledOnce();
  expect(port.rebuildMomentFts).not.toHaveBeenCalled();
});

it("KeyRotationStore 在当前事务中比较原值，冲突时保留旧密钥并记录失败", async () => {
  const { db, tx } = emptyDatabase();
  const raw = JSON.stringify({ api_key_enc: await encryptSecret("fixture", bindings) });
  const target = {
    ...bindings,
    DATA_ENCRYPTION_KEY_ID: "next",
    DATA_ENCRYPTION_KEY: crypto.randomUUID(),
    DATA_ENCRYPTION_KEYRING: JSON.stringify({
      [bindings.DATA_ENCRYPTION_KEY_ID!]: bindings.DATA_ENCRYPTION_KEY,
    }),
  };
  const store = {
    getConfigRow: vi.fn<KeyRotationStore["getConfigRow"]>(async (_, key) =>
      key === "model_config" ? { value_json: raw, updated_at: 1 } : null,
    ),
    setConfig: vi.fn<KeyRotationStore["setConfig"]>(),
    compareAndSetConfig: vi.fn<KeyRotationStore["compareAndSetConfig"]>().mockResolvedValue(false),
    getMcpServerRow: vi.fn(),
    listMcpServerRows: vi.fn().mockResolvedValue([]),
  } satisfies KeyRotationStore;
  await expect(rotateDataEncryptionKeys(store, db, target, { now: () => 2 })).rejects.toMatchObject(
    { code: "VERSION_CONFLICT" },
  );
  expect(store.getConfigRow).toHaveBeenCalledWith(tx, "model_config");
  expect(store.compareAndSetConfig.mock.calls[0]?.[0]).toBe(tx);
  expect(store.compareAndSetConfig).toHaveBeenCalledWith(
    tx,
    "model_config",
    raw,
    expect.any(String),
    true,
    2,
  );
  expect(JSON.parse(store.setConfig.mock.calls.at(-1)![2])).toMatchObject({
    status: "failed",
    old_keys_retirable: false,
    rotated_slots: [],
  });
});

it("RecoveryModePorts 对账证据冲突时废弃前次核验，保持冻结且不确认外发", async () => {
  const { db } = emptyDatabase();
  let state: string | undefined;
  const ports = {
    getConfigRow: async () => (state ? { value_json: state } : null),
    setConfig: async (_, key, raw) => {
      expect(key).toBe("recovery_state");
      state = raw;
    },
    getOutboundDelivery: vi.fn(),
    markOutboxSent: vi.fn(),
    updateApprovalPart: vi.fn(),
    updateBrowserHandoffPart: vi.fn(),
    upsertOutboundDeliveryState: vi.fn(),
  } satisfies RecoveryModePorts;
  await freezeRecoveryMode(ports, bindings, db, "drill", 1);
  const previous = await reconcileRecoverySnapshot(
    ports,
    db,
    bindings,
    { audit_reference: "first" },
    2,
  );
  await expect(
    reconcileRecoverySnapshot(
      ports,
      db,
      bindings,
      {
        audit_reference: "second",
        completed_external_ops: [{ outbox_id: "same", channel: "web" }],
        unknown_outcome_ops: [{ outbox_id: "same" }],
      },
      3,
    ),
  ).rejects.toMatchObject({ code: "RECOVERY_EVIDENCE_CONFLICT" });
  await expect(
    unfreezeRecoveryMode(
      ports,
      bindings,
      db,
      { confirm_verified: true, reconciliation_id: previous.reconciliation_id },
      4,
    ),
  ).rejects.toMatchObject({ code: "RECOVERY_VERIFICATION_REQUIRED" });
  expect(await getRecoveryEpoch(ports, db)).toBe(1);
  expect(JSON.parse(state!)).toMatchObject({ frozen: true, reconciliation: null });
  expect(ports.markOutboxSent).not.toHaveBeenCalled();
  expect(ports.upsertOutboundDeliveryState).not.toHaveBeenCalled();
});
