import { newId, toIso, type ArtifactShareState, type ArtifactType } from "@shiguang/shared";
import type { SqliteDatabase, SqliteExecutor } from "./sqlite";

interface ShareRow {
  share_epoch: number;
  binding_id: string | null;
  version: number | null;
  updated_at: number | null;
}

/** Read epoch and binding from a single snapshot, without selecting the token digest. */
export async function getArtifactShareState(
  db: SqliteExecutor,
  artifactId: string,
): Promise<ArtifactShareState | null> {
  const row = await db.get<ShareRow>(
    `SELECT a.share_epoch, s.version, s.binding_id, s.updated_at
       FROM artifacts a LEFT JOIN artifact_shares s ON s.artifact_id = a.id
      WHERE a.id = ? AND a.deleted_at IS NULL`,
    artifactId,
  );
  if (!row) return null;
  return {
    share_epoch: row.share_epoch,
    share:
      row.binding_id === null
        ? null
        : {
            binding_id: row.binding_id,
            version: row.version!,
            updated_at: toIso(row.updated_at!)!,
          },
  };
}

export interface CreateShare {
  artifactId: string;
  version: number;
  expectedShareEpoch: number;
  tokenHash: string;
}
export interface RevokeShare {
  artifactId: string;
  bindingId: string;
}
export interface UpdateShare extends RevokeShare {
  version: number;
}

export type ArtifactAuditAction =
  | "share_created"
  | "share_updated"
  | "share_revoked"
  | "artifact_deleted"
  | "artifact_restored"
  | "artifact_purged"
  | "media_deleted"
  | "media_kept_referenced"
  | "media_delete_failed";

export const recordArtifactAudit = async (
  db: SqliteExecutor,
  entry: {
    artifactId?: string | null;
    version?: number | null;
    bindingId?: string | null;
    shareEpoch?: number | null;
    r2Key?: string | null;
    action: ArtifactAuditAction;
    reason?: string;
    occurredAt: number;
    detail?: Record<string, unknown>;
  },
): Promise<void> => {
  await db.run(
    `INSERT INTO artifact_audit
      (id, artifact_id, version, binding_id, share_epoch, r2_key, action, reason, occurred_at, detail_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId("aaud"),
    entry.artifactId ?? null,
    entry.version ?? null,
    entry.bindingId ?? null,
    entry.shareEpoch ?? null,
    entry.r2Key ?? null,
    entry.action,
    entry.reason ?? "",
    entry.occurredAt,
    JSON.stringify(entry.detail ?? {}),
  );
};

// Expected failures are data: custom Error properties do not survive DO RPC.
export type ShareMutationResult = ArtifactShareState | { error: "not_found" | "conflict" };

function mutateShare(
  db: SqliteDatabase,
  input: CreateShare | UpdateShare | RevokeShare,
  now: number,
): Promise<ShareMutationResult> {
  return db.transaction(async (tx): Promise<ShareMutationResult> => {
    const { artifactId } = input;
    const state = await getArtifactShareState(tx, artifactId);
    if (!state) return { error: "not_found" };
    if ("expectedShareEpoch" in input) {
      if (state.share || state.share_epoch !== input.expectedShareEpoch)
        return { error: "conflict" };
    } else if (state.share?.binding_id !== input.bindingId) {
      return { error: "conflict" };
    }

    let share: ArtifactShareState["share"] = null;
    let action: ArtifactAuditAction;
    let auditVersion: number | null;
    let auditBindingId: string | null;
    if ("version" in input) {
      const revision = await tx.get(
        `SELECT 1 FROM artifact_revisions WHERE artifact_id = ? AND version = ?`,
        artifactId,
        input.version,
      );
      if (!revision) return { error: "not_found" };
      const bindingId = newId("binding");
      if ("tokenHash" in input) {
        await tx.run(
          `INSERT INTO artifact_shares (artifact_id, version, token_hash, binding_id, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
          artifactId,
          input.version,
          input.tokenHash,
          bindingId,
          now,
        );
        action = "share_created";
      } else {
        await tx.run(
          `UPDATE artifact_shares SET version = ?, binding_id = ?, updated_at = ? WHERE artifact_id = ?`,
          input.version,
          bindingId,
          now,
          artifactId,
        );
        action = "share_updated";
      }
      share = { version: input.version, binding_id: bindingId, updated_at: toIso(now)! };
      auditVersion = input.version;
      auditBindingId = bindingId;
    } else {
      await tx.run(`DELETE FROM artifact_shares WHERE artifact_id = ?`, artifactId);
      action = "share_revoked";
      auditVersion = state.share?.version ?? null;
      auditBindingId = state.share?.binding_id ?? null;
    }
    const nextEpoch = state.share_epoch + 1;
    await tx.run(`UPDATE artifacts SET share_epoch = share_epoch + 1 WHERE id = ?`, artifactId);
    await recordArtifactAudit(tx, {
      artifactId,
      version: auditVersion,
      bindingId: auditBindingId,
      shareEpoch: nextEpoch,
      action,
      reason: action === "share_revoked" ? "owner_revoke" : "owner_confirm",
      occurredAt: now,
    });
    return { share_epoch: nextEpoch, share };
  });
}

export const createArtifactShare = (db: SqliteDatabase, input: CreateShare, now: number) =>
  mutateShare(db, input, now);
export const updateArtifactShare = (db: SqliteDatabase, input: UpdateShare, now: number) =>
  mutateShare(db, input, now);
export const revokeArtifactShare = (db: SqliteDatabase, input: RevokeShare, now: number) =>
  mutateShare(db, input, now);

/** Internal Worker projection. The private object key is never rendered. */
export interface PublicArtifactShare {
  version: number;
  binding_id: string;
  title: string;
  type: ArtifactType;
  mime_type: string;
  size_bytes: number;
  content_text: string | null;
  r2_key: string | null;
}

async function readPublicShare(
  db: SqliteExecutor,
  tokenHash: string,
  bindingId: string | null,
): Promise<PublicArtifactShare | null> {
  const row = await db.get<PublicArtifactShare>(
    `SELECT s.binding_id, r.version, r.title, r.type, r.mime_type, r.size_bytes, r.content_text, r.r2_key
       FROM artifact_shares s
       JOIN artifacts a ON a.id = s.artifact_id AND a.deleted_at IS NULL
       JOIN artifact_revisions r ON r.artifact_id = s.artifact_id AND r.version = s.version
      WHERE s.token_hash = ? AND (? IS NULL OR s.binding_id = ?)`,
    tokenHash,
    bindingId,
    bindingId,
  );
  if (!row || (row.content_text === null) === (row.r2_key === null)) return null;
  return row;
}

export const resolveArtifactShare = (db: SqliteExecutor, tokenHash: string) =>
  readPublicShare(db, tokenHash, null);

export const resolveArtifactShareDownload = (
  db: SqliteExecutor,
  tokenHash: string,
  bindingId: string,
) => readPublicShare(db, tokenHash, bindingId);

export const revokeArtifactShareForDeletedArtifact = async (
  db: SqliteExecutor,
  artifactId: string,
  now = Date.now(),
) => {
  const existing = await db.get<{ version: number; binding_id: string }>(
    `SELECT version, binding_id FROM artifact_shares WHERE artifact_id = ?`,
    artifactId,
  );
  await db.run("DELETE FROM artifact_shares WHERE artifact_id = ?", artifactId);
  await db.run("UPDATE artifacts SET share_epoch = share_epoch + 1 WHERE id = ?", artifactId);
  if (existing) {
    const row = await db.get<{ share_epoch: number }>(
      `SELECT share_epoch FROM artifacts WHERE id = ?`,
      artifactId,
    );
    await recordArtifactAudit(db, {
      artifactId,
      version: existing.version,
      bindingId: existing.binding_id,
      shareEpoch: row?.share_epoch ?? null,
      action: "share_revoked",
      reason: "artifact_deleted",
      occurredAt: now,
    });
  }
};
