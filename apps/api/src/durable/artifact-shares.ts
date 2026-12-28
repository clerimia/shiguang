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
    share: row.binding_id === null ? null : {
      binding_id: row.binding_id,
      version: row.version!,
      updated_at: toIso(row.updated_at!)!,
    },
  };
}

interface CreateShare {
  artifactId: string;
  version: number;
  expectedShareEpoch: number;
  tokenHash: string;
}
interface RevokeShare {
  artifactId: string;
  bindingId: string;
}
interface UpdateShare extends RevokeShare {
  version: number;
}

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
      if (state.share || state.share_epoch !== input.expectedShareEpoch) return { error: "conflict" };
    } else if (state.share?.binding_id !== input.bindingId) {
      return { error: "conflict" };
    }

    let share: ArtifactShareState["share"] = null;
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
          artifactId, input.version, input.tokenHash, bindingId, now,
        );
      } else {
        await tx.run(
          `UPDATE artifact_shares SET version = ?, binding_id = ?, updated_at = ? WHERE artifact_id = ?`,
          input.version, bindingId, now, artifactId,
        );
      }
      share = { version: input.version, binding_id: bindingId, updated_at: toIso(now)! };
    } else {
      await tx.run(`DELETE FROM artifact_shares WHERE artifact_id = ?`, artifactId);
    }
    await tx.run(`UPDATE artifacts SET share_epoch = share_epoch + 1 WHERE id = ?`, artifactId);
    return { share_epoch: state.share_epoch + 1, share };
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
    tokenHash, bindingId, bindingId,
  );
  if (!row || (row.content_text === null) === (row.r2_key === null)) return null;
  return row;
}

export const resolveArtifactShare = (db: SqliteExecutor, tokenHash: string) =>
  readPublicShare(db, tokenHash, null);

export const resolveArtifactShareDownload = (db: SqliteExecutor, tokenHash: string, bindingId: string) =>
  readPublicShare(db, tokenHash, bindingId);

export const revokeArtifactShareForDeletedArtifact=async(db:SqliteExecutor,artifactId:string)=>{
  await db.run("DELETE FROM artifact_shares WHERE artifact_id=?",artifactId);
  await db.run("UPDATE artifacts SET share_epoch=share_epoch+1 WHERE id=?",artifactId);
};
