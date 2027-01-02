import {
  toIso,
  type ArtifactDetail,
  type ArtifactListResponse,
  type ArtifactRevision,
  type ArtifactShareState,
  type ArtifactSummary,
  type MachineRole,
  type PublishArtifactInput,
} from "@shiguang/shared";
import type { RestoreArtifactResult } from "../../durable/artifact-gc";
import type {
  ArtifactAuditAction,
  CreateShare,
  PublicArtifactShare,
  RevokeShare,
  ShareMutationResult,
  UpdateShare,
} from "../../durable/artifact-shares";
import type { ArtifactListFilter, SoftDeleteArtifactResult } from "../../durable/repos/artifacts";
import type { SqliteExecutor } from "../../durable/sqlite";
import { badRequest } from "../../lib/errors";

const DEFAULT_ARTIFACT_RETENTION_MS = 30 * 24 * 60 * 60_000;

export interface ArtifactAuditEntry {
  artifactId?: string | null;
  version?: number | null;
  bindingId?: string | null;
  shareEpoch?: number | null;
  r2Key?: string | null;
  action: ArtifactAuditAction;
  reason?: string;
  occurredAt: number;
  detail?: Record<string, unknown>;
}

export interface ArtifactRepoPort {
  list(filter: ArtifactListFilter): Promise<ArtifactListResponse>;
  getDetail(id: string): Promise<ArtifactDetail | null>;
  getRevision(
    id: string,
    version: number,
  ): Promise<{ artifact: ArtifactSummary; revision: ArtifactRevision } | null>;
  softDelete(
    tx: SqliteExecutor,
    artifactId: string,
    now: number,
    purgeAfter: number,
  ): Promise<SoftDeleteArtifactResult | null>;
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
  enqueueMediaGc(
    tx: SqliteExecutor,
    artifactId: string,
    eligibleAt: number,
    now: number,
  ): Promise<number>;
  recordAudit(tx: SqliteExecutor, entry: ArtifactAuditEntry): Promise<void>;
  restoreWithLifecycle(
    tx: SqliteExecutor,
    artifactId: string,
    now: number,
  ): Promise<RestoreArtifactResult>;
}

export interface ArtifactRunBinding {
  authorizedMachineId: string | null;
  authorizedMachineRole: MachineRole | null;
}

export interface ArtifactPublishRequest extends PublishArtifactInput {
  taskId?: string | null;
  runId?: string | null;
  authorizedMachineId?: string | null;
}

export interface PublishedArtifact {
  artifact: ArtifactSummary;
  revision: ArtifactRevision;
  isNew: boolean;
}

export interface ArtifactPublishCommand {
  input: PublishArtifactInput & {
    taskId?: string | null;
    runId?: string | null;
  };
  sourceMachineId: string | undefined;
  authorizedMachineId: string | null | undefined;
  authorizedMachineRole: MachineRole | null;
  now: number;
}

export interface ArtifactPublishPort {
  getRunBinding(runId: string): Promise<ArtifactRunBinding | null>;
  getDefaultMachineId(): Promise<string | undefined>;
  publish(command: ArtifactPublishCommand): Promise<PublishedArtifact>;
}

export interface ArtifactServiceDeps {
  repo: ArtifactRepoPort;
  shares: ArtifactSharePort;
  lifecycle: ArtifactLifecyclePort;
  publication: ArtifactPublishPort;
  now: () => number;
  retentionMs?: number;
}

/**
 * 交付领域协调服务：统一管理查询、发布授权校验、软删除（30 天保留期 + 分享撤销 + GC 入队 + 审计）
 * 与公开分享用例，避免底层仓储反向依赖分享实现。冻结门禁、串行锁、事务边界与闹钟同步由 UserHub 负责。
 */
export class ArtifactService {
  private readonly retentionMs: number;

  constructor(private readonly deps: ArtifactServiceDeps) {
    this.retentionMs = deps.retentionMs ?? DEFAULT_ARTIFACT_RETENTION_MS;
  }

  list(filter: ArtifactListFilter = {}): Promise<ArtifactListResponse> {
    return this.deps.repo.list(filter);
  }

  getDetail(id: string): Promise<ArtifactDetail | null> {
    return this.deps.repo.getDetail(id);
  }

  getRevision(
    id: string,
    version: number,
  ): Promise<{ artifact: ArtifactSummary; revision: ArtifactRevision } | null> {
    return this.deps.repo.getRevision(id, version);
  }

  /**
   * 校验任务运行绑定的设备授权并解析默认来源设备，再委托注入的发布端口完成拉取/落库/广播。
   */
  async publish(input: ArtifactPublishRequest): Promise<PublishedArtifact> {
    const run = input.runId ? await this.deps.publication.getRunBinding(input.runId) : null;
    const boundMachineId = input.runId
      ? (run?.authorizedMachineId ?? null)
      : input.authorizedMachineId;
    if (
      input.runId &&
      input.source_machine_path &&
      (!boundMachineId || input.authorizedMachineId !== boundMachineId)
    ) {
      throw badRequest("交付来源未获授权");
    }
    if (boundMachineId && input.source_machine_id && input.source_machine_id !== boundMachineId) {
      throw badRequest("任务已绑定另一台设备，不能从指定设备交付");
    }
    const sourceMachineId =
      input.source_machine_path && input.content_text === undefined
        ? (boundMachineId ??
          input.source_machine_id ??
          (await this.deps.publication.getDefaultMachineId()))
        : undefined;
    if (input.source_machine_path && input.content_text === undefined && !sourceMachineId) {
      throw badRequest("没有指定来源设备或专属电脑");
    }
    return this.deps.publication.publish({
      input: { ...input, source_machine_id: sourceMachineId },
      sourceMachineId,
      authorizedMachineId: boundMachineId,
      authorizedMachineRole: run?.authorizedMachineRole ?? null,
      now: this.deps.now(),
    });
  }

  /**
   * 在同一事务与同一时间戳内协调 30 天保留期软删除、公开分享撤销、媒体 GC 入队与删除审计；
   * 重复删除或目标不存在时直接跳过，防止无意义递增 share_epoch 或重复写审计。任一步失败均上抛以触发整事务回滚。
   */
  async delete(tx: SqliteExecutor, artifactId: string): Promise<boolean> {
    const now = this.deps.now();
    const purgeAfter = now + this.retentionMs;
    const deleted = await this.deps.repo.softDelete(tx, artifactId, now, purgeAfter);
    if (!deleted) return false;

    await this.deps.shares.revokeForDeletedArtifact(tx, artifactId, now);
    const mediaCount = await this.deps.lifecycle.enqueueMediaGc(tx, artifactId, purgeAfter, now);
    await this.deps.lifecycle.recordAudit(tx, {
      artifactId,
      shareEpoch: deleted.shareEpoch + 1,
      action: "artifact_deleted",
      reason: "user_delete",
      occurredAt: now,
      detail: { purge_after: toIso(purgeAfter), media_count: mediaCount },
    });
    return true;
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
