import type { ArtifactShareState } from "@shiguang/shared";
import type { RestoreArtifactResult } from "../../durable/artifact-gc";
import type {
  CreateShare,
  PublicArtifactShare,
  RevokeShare,
  ShareMutationResult,
  UpdateShare,
} from "../../durable/artifact-shares";
import type { SqliteExecutor } from "../../durable/sqlite";

export interface ArtifactDeleteRepo {
  softDelete(tx: SqliteExecutor, artifactId: string, now: number): Promise<boolean>;
}

export interface ArtifactSharePort {
  getState(artifactId: string): Promise<ArtifactShareState | null>;
  create(input: CreateShare, now: number): Promise<ShareMutationResult>;
  update(input: UpdateShare, now: number): Promise<ShareMutationResult>;
  revoke(input: RevokeShare, now: number): Promise<ShareMutationResult>;
  resolvePublic(tokenHash: string): Promise<PublicArtifactShare | null>;
  resolvePublicDownload(tokenHash: string, bindingId: string): Promise<PublicArtifactShare | null>;
  revokeForDeletedArtifact(tx: SqliteExecutor, artifactId: string, now: number): Promise<void>;
}

export interface ArtifactLifecyclePort {
  deleteWithLifecycle(tx: SqliteExecutor, artifactId: string, now: number): Promise<boolean>;
  restoreWithLifecycle(
    tx: SqliteExecutor,
    artifactId: string,
    now: number,
  ): Promise<RestoreArtifactResult>;
}

export interface ArtifactServiceDeps {
  repo: ArtifactDeleteRepo;
  shares: ArtifactSharePort;
  lifecycle: ArtifactLifecyclePort;
  now: () => number;
}

/**
 * 交付领域协调服务：把软删除与公开分享撤销收拢到同一事务边界，
 * 避免底层仓储反向依赖分享实现。冻结门禁、串行锁、事务开启与闹钟同步仍由 UserHub 负责。
 */
export class ArtifactService {
  constructor(private readonly deps: ArtifactServiceDeps) {}

  /**
   * 仅在软删除实际生效时撤销公开分享，并复用同一时间戳避免审计与 deleted_at 漂移；
   * 重复删除直接跳过，防止无意义递增 share_epoch。若撤销失败，异常上抛以触发整事务回滚。
   */
  async deleteWithShareRevocation(tx: SqliteExecutor, artifactId: string): Promise<boolean> {
    const now = this.deps.now();
    const deleted = await this.deps.repo.softDelete(tx, artifactId, now);
    if (!deleted) return false;
    await this.deps.shares.revokeForDeletedArtifact(tx, artifactId, now);
    return true;
  }

  deleteWithLifecycle(tx: SqliteExecutor, artifactId: string): Promise<boolean> {
    return this.deps.lifecycle.deleteWithLifecycle(tx, artifactId, this.deps.now());
  }

  restore(tx: SqliteExecutor, artifactId: string): Promise<RestoreArtifactResult> {
    return this.deps.lifecycle.restoreWithLifecycle(tx, artifactId, this.deps.now());
  }

  getShareState(artifactId: string): Promise<ArtifactShareState | null> {
    return this.deps.shares.getState(artifactId);
  }

  createShare(input: CreateShare): Promise<ShareMutationResult> {
    return this.deps.shares.create(input, this.deps.now());
  }

  updateShare(input: UpdateShare): Promise<ShareMutationResult> {
    return this.deps.shares.update(input, this.deps.now());
  }

  revokeShare(input: RevokeShare): Promise<ShareMutationResult> {
    return this.deps.shares.revoke(input, this.deps.now());
  }

  resolvePublicShare(tokenHash: string): Promise<PublicArtifactShare | null> {
    return this.deps.shares.resolvePublic(tokenHash);
  }

  resolvePublicShareDownload(
    tokenHash: string,
    bindingId: string,
  ): Promise<PublicArtifactShare | null> {
    return this.deps.shares.resolvePublicDownload(tokenHash, bindingId);
  }
}
