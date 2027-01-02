import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { toIso, type ArtifactDetail, type ArtifactShareState } from "@shiguang/shared";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  ARTIFACT_RETENTION_MS,
  enqueueArtifactMediaForGc,
  recordArtifactAudit,
  restoreArtifactWithLifecycle,
} from "../../durable/artifact-gc";
import {
  createArtifactShare,
  revokeArtifactShareForDeletedArtifact,
  type PublicArtifactShare,
} from "../../durable/artifact-shares";
import {
  getArtifactDetail,
  getArtifactRevision,
  listArtifacts,
  publishArtifactRecord,
  softDeleteArtifactRecord,
} from "../../durable/repos/artifacts";
import type { SqliteExecutor } from "../../durable/sqlite";
import type { Env } from "../../env";
import {
  ArtifactService,
  type ArtifactLifecyclePort,
  type ArtifactPublishPort,
  type ArtifactRepoPort,
  type ArtifactSharePort,
} from "./artifact.service";

const FIXED_NOW = 1_760_000_000_000;
const ISO_NOW = new Date(FIXED_NOW).toISOString();

const sampleShareState = (overrides: Partial<ArtifactShareState> = {}): ArtifactShareState => ({
  share_epoch: 1,
  share: {
    binding_id: "binding_1",
    version: 1,
    updated_at: ISO_NOW,
  },
  ...overrides,
});

const samplePublicShare: PublicArtifactShare = {
  version: 1,
  binding_id: "binding_1",
  title: "示例交付",
  type: "document",
  mime_type: "text/markdown",
  size_bytes: 12,
  content_text: "# hello",
  r2_key: null,
};

const sampleDetail = (id: string): ArtifactDetail => {
  const artifact = {
    id,
    title: "示例交付",
    type: "document" as const,
    mime_type: "text/markdown",
    language: null,
    current_version: 1,
    size_bytes: 12,
    summary: "",
    task_id: null,
    run_id: null,
    source_machine_id: null,
    source_machine_path: null,
    created_at: ISO_NOW,
    updated_at: ISO_NOW,
  };
  const revision = {
    id: "arev_1",
    artifact_id: id,
    version: 1,
    title: artifact.title,
    type: artifact.type,
    language: null,
    summary: "",
    base_version: null,
    mime_type: artifact.mime_type,
    content_text: "# hello",
    r2_key: null,
    download_url: `/api/artifacts/${id}/versions/1/download`,
    size_bytes: 12,
    sha256: null,
    change_note: "初始版本",
    task_id: null,
    run_id: null,
    source_machine_id: null,
    source_machine_path: null,
    created_at: ISO_NOW,
  };
  const { content_text: _omitted, ...revSummary } = revision;
  return { artifact, current_revision: revision, revisions: [revSummary] };
};

const createSetup = (
  repoOverrides: Partial<ArtifactRepoPort> = {},
  shareOverrides: Partial<ArtifactSharePort> = {},
  lifecycleOverrides: Partial<ArtifactLifecyclePort> = {},
  publicationOverrides: Partial<ArtifactPublishPort> = {},
) => {
  const order: string[] = [];
  const detail = sampleDetail("art_1");
  const repo: ArtifactRepoPort = {
    list: vi.fn(async () => ({ items: [detail.artifact], next_cursor: null })),
    getDetail: vi.fn(async () => detail),
    getRevision: vi.fn(async () => ({
      artifact: detail.artifact,
      revision: detail.current_revision,
    })),
    softDelete: vi.fn(async () => {
      order.push("softDelete");
      return { shareEpoch: 1 };
    }),
    ...repoOverrides,
  };
  const shares: ArtifactSharePort = {
    getState: vi.fn(async () => sampleShareState()),
    create: vi.fn(async () => sampleShareState()),
    update: vi.fn(async () => sampleShareState({ share_epoch: 2 })),
    revoke: vi.fn(async () => ({ share_epoch: 2, share: null })),
    resolvePublic: vi.fn(async () => samplePublicShare),
    resolvePublicDownload: vi.fn(async () => samplePublicShare),
    revokeForDeletedArtifact: vi.fn(async () => {
      order.push("revokeForDeletedArtifact");
    }),
    ...shareOverrides,
  };
  const lifecycle: ArtifactLifecyclePort = {
    enqueueMediaGc: vi.fn(async () => {
      order.push("enqueueMediaGc");
      return 2;
    }),
    recordAudit: vi.fn(async () => {
      order.push("recordAudit");
    }),
    restoreWithLifecycle: vi.fn(async (_tx, id) => ({
      status: "restored" as const,
      artifact: sampleDetail(id),
      alreadyActive: false,
    })),
    ...lifecycleOverrides,
  };
  const publication: ArtifactPublishPort = {
    getRunBinding: vi.fn(async () => null),
    getDefaultMachineId: vi.fn(async () => "mach_home"),
    publish: vi.fn(async () => ({
      artifact: detail.artifact,
      revision: detail.current_revision,
      isNew: true,
    })),
    ...publicationOverrides,
  };
  const now = vi.fn(() => FIXED_NOW);
  const tx = {} as SqliteExecutor;
  const service = new ArtifactService({
    repo,
    shares,
    lifecycle,
    publication,
    now,
    retentionMs: ARTIFACT_RETENTION_MS,
  });
  return { service, repo, shares, lifecycle, publication, now, tx, order };
};

describe("ArtifactService.delete", () => {
  it("coordinates soft-delete, share revocation, GC enqueue, and audit in one transaction with one clock", async () => {
    const { service, repo, shares, lifecycle, now, tx, order } = createSetup();
    const expectedPurgeAfter = FIXED_NOW + ARTIFACT_RETENTION_MS;

    expect(await service.delete(tx, "art_1")).toBe(true);
    expect(now).toHaveBeenCalledTimes(1);
    expect(repo.softDelete).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW, expectedPurgeAfter);
    expect(shares.revokeForDeletedArtifact).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW);
    expect(lifecycle.enqueueMediaGc).toHaveBeenCalledWith(
      tx,
      "art_1",
      expectedPurgeAfter,
      FIXED_NOW,
    );
    expect(lifecycle.recordAudit).toHaveBeenCalledWith(tx, {
      artifactId: "art_1",
      shareEpoch: 2,
      action: "artifact_deleted",
      reason: "user_delete",
      occurredAt: FIXED_NOW,
      detail: { purge_after: toIso(expectedPurgeAfter), media_count: 2 },
    });
    expect(order).toEqual([
      "softDelete",
      "revokeForDeletedArtifact",
      "enqueueMediaGc",
      "recordAudit",
    ]);
  });

  it("skips share revocation, GC enqueue, and audit when the artifact is already deleted or missing", async () => {
    const { service, repo, shares, lifecycle, tx } = createSetup({
      softDelete: vi.fn(async () => null),
    });

    expect(await service.delete(tx, "art_missing")).toBe(false);
    expect(repo.softDelete).toHaveBeenCalledWith(
      tx,
      "art_missing",
      FIXED_NOW,
      FIXED_NOW + ARTIFACT_RETENTION_MS,
    );
    expect(shares.revokeForDeletedArtifact).not.toHaveBeenCalled();
    expect(lifecycle.enqueueMediaGc).not.toHaveBeenCalled();
    expect(lifecycle.recordAudit).not.toHaveBeenCalled();
  });

  it("propagates revocation errors so the outer transaction rolls back", async () => {
    const { service, shares, lifecycle, tx } = createSetup(
      {},
      {
        revokeForDeletedArtifact: vi.fn(async () => {
          throw new Error("share revoke failed");
        }),
      },
    );

    await expect(service.delete(tx, "art_1")).rejects.toThrow("share revoke failed");
    expect(shares.revokeForDeletedArtifact).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW);
    expect(lifecycle.enqueueMediaGc).not.toHaveBeenCalled();
    expect(lifecycle.recordAudit).not.toHaveBeenCalled();
  });
});

describe("ArtifactService reads and publish authorization", () => {
  it("delegates list, detail, and revision reads to the repository port", async () => {
    const { service, repo } = createSetup();
    const filter = { type: "document" as const, taskId: "task_1", q: "周报", limit: 10 };

    const listed = await service.list(filter);
    expect(listed.items).toHaveLength(1);
    expect(repo.list).toHaveBeenCalledWith(filter);

    const detail = await service.getDetail("art_1");
    expect(detail?.artifact.id).toBe("art_1");
    expect(repo.getDetail).toHaveBeenCalledWith("art_1");

    const revision = await service.getRevision("art_1", 1);
    expect(revision?.revision.version).toBe(1);
    expect(repo.getRevision).toHaveBeenCalledWith("art_1", 1);
  });

  it("enforces run machine-binding authorization before delegating publish", async () => {
    const { service, publication } = createSetup(
      {},
      {},
      {},
      {
        getRunBinding: vi.fn(async () => ({
          authorizedMachineId: "mach_bound",
          authorizedMachineRole: "server" as const,
        })),
      },
    );

    await expect(
      service.publish({
        title: "越权文件",
        type: "file",
        source_machine_path: "out/a.bin",
        runId: "run_1",
        authorizedMachineId: "mach_other",
      }),
    ).rejects.toThrow("交付来源未获授权");
    expect(publication.publish).not.toHaveBeenCalled();

    await expect(
      service.publish({
        title: "错绑设备",
        type: "file",
        source_machine_path: "out/a.bin",
        source_machine_id: "mach_other",
        runId: "run_1",
        authorizedMachineId: "mach_bound",
      }),
    ).rejects.toThrow("任务已绑定另一台设备，不能从指定设备交付");
    expect(publication.publish).not.toHaveBeenCalled();

    await service.publish({
      title: "授权文件",
      type: "file",
      source_machine_path: "out/a.bin",
      runId: "run_1",
      authorizedMachineId: "mach_bound",
    });
    expect(publication.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceMachineId: "mach_bound",
        authorizedMachineId: "mach_bound",
        authorizedMachineRole: "server",
        now: FIXED_NOW,
      }),
    );
  });

  it("falls back to the default machine id or rejects when no machine is available", async () => {
    const withDefault = createSetup();
    await withDefault.service.publish({
      title: "默认设备文件",
      type: "file",
      source_machine_path: "out/report.pdf",
    });
    expect(withDefault.publication.getDefaultMachineId).toHaveBeenCalledTimes(1);
    expect(withDefault.publication.publish).toHaveBeenCalledWith(
      expect.objectContaining({ sourceMachineId: "mach_home", now: FIXED_NOW }),
    );

    const withoutDefault = createSetup(
      {},
      {},
      {},
      { getDefaultMachineId: vi.fn(async () => undefined) },
    );
    await expect(
      withoutDefault.service.publish({
        title: "无设备文件",
        type: "file",
        source_machine_path: "out/report.pdf",
      }),
    ).rejects.toThrow("没有指定来源设备或专属电脑");
    expect(withoutDefault.publication.publish).not.toHaveBeenCalled();
  });
});

describe("ArtifactService share and lifecycle delegation", () => {
  it("passes the injected clock to restore and share mutations", async () => {
    const { service, lifecycle, shares, now, tx } = createSetup();

    const restored = await service.restore(tx, "art_1");
    expect(restored.status).toBe("restored");
    expect(lifecycle.restoreWithLifecycle).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW);

    await service.createShare({
      artifactId: "art_1",
      version: 1,
      expectedShareEpoch: 0,
      tokenHash: "hash_1",
    });
    expect(shares.create).toHaveBeenCalledWith(
      { artifactId: "art_1", version: 1, expectedShareEpoch: 0, tokenHash: "hash_1" },
      FIXED_NOW,
    );

    await service.updateShare({ artifactId: "art_1", version: 2, bindingId: "binding_1" });
    expect(shares.update).toHaveBeenCalledWith(
      { artifactId: "art_1", version: 2, bindingId: "binding_1" },
      FIXED_NOW,
    );

    await service.revokeShare({ artifactId: "art_1", bindingId: "binding_2" });
    expect(shares.revoke).toHaveBeenCalledWith(
      { artifactId: "art_1", bindingId: "binding_2" },
      FIXED_NOW,
    );
    expect(now).toHaveBeenCalledTimes(4);
  });

  it("preserves conflict/not_found data results and public share reads verbatim", async () => {
    const { service, shares, tx } = createSetup(
      {},
      {
        create: vi.fn(async () => ({ error: "conflict" as const })),
        update: vi.fn(async () => ({ error: "not_found" as const })),
        resolvePublic: vi.fn(async () => null),
        resolvePublicDownload: vi.fn(async () => samplePublicShare),
      },
      {
        restoreWithLifecycle: vi.fn(async () => ({
          status: "expired" as const,
          deletedAt: FIXED_NOW - 100,
          purgeAfter: FIXED_NOW - 1,
        })),
      },
    );

    expect(
      await service.createShare({
        artifactId: "art_1",
        version: 1,
        expectedShareEpoch: 0,
        tokenHash: "hash_1",
      }),
    ).toEqual({ error: "conflict" });
    expect(
      await service.updateShare({ artifactId: "art_1", version: 2, bindingId: "stale" }),
    ).toEqual({ error: "not_found" });
    expect(await service.restore(tx, "art_1")).toMatchObject({ status: "expired" });
    expect(await service.resolvePublicShare("bad")).toBeNull();
    expect(await service.resolvePublicShareDownload("good", "binding_1")).toEqual(
      samplePublicShare,
    );
    expect(await service.getShareState("art_1")).toEqual(sampleShareState());
    expect(shares.getState).toHaveBeenCalledWith("art_1");
  });
});

describe("ArtifactService.delete production SQLite atomicity", () => {
  it("rolls back soft-delete, purge_after, share revocation, GC queue, and audit atomically and stays idempotent on repeat delete", async () => {
    const bindings = env as unknown as Env;
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const r2Key = "artifacts/art_prod_atomic/blob_1";
      const published = await publishArtifactRecord(
        db,
        {
          artifactId: "art_prod_atomic",
          title: "生产删除原子性测试",
          type: "file",
          mimeType: "application/octet-stream",
          r2Key,
          sizeBytes: 5,
        },
        FIXED_NOW,
      );
      const artifactId = published.artifact.id;
      const created = await createArtifactShare(
        db,
        { artifactId, version: 1, expectedShareEpoch: 0, tokenHash: "tok_hash_prod_atomic" },
        FIXED_NOW + 1,
      );
      expect("share" in created && created.share).toBeTruthy();

      const repo: ArtifactRepoPort = {
        list: (filter) => listArtifacts(db, filter),
        getDetail: (id) => getArtifactDetail(db, id),
        getRevision: (id, version) => getArtifactRevision(db, id, version),
        softDelete: softDeleteArtifactRecord,
      };
      const baseShares: ArtifactSharePort = {
        getState: async () => null,
        create: async () => ({ error: "not_found" }),
        update: async () => ({ error: "not_found" }),
        revoke: async () => ({ error: "not_found" }),
        resolvePublic: async () => null,
        resolvePublicDownload: async () => null,
        revokeForDeletedArtifact: revokeArtifactShareForDeletedArtifact,
      };
      const baseLifecycle: ArtifactLifecyclePort = {
        enqueueMediaGc: enqueueArtifactMediaForGc,
        recordAudit: recordArtifactAudit,
        restoreWithLifecycle: restoreArtifactWithLifecycle,
      };
      const noopPublication: ArtifactPublishPort = {
        getRunBinding: async () => null,
        getDefaultMachineId: async () => undefined,
        publish: async () => {
          throw new Error("unused");
        },
      };

      const expectCleanRollback = async () => {
        const row = await db.get<{
          deleted_at: number | null;
          purge_after: number | null;
          share_epoch: number;
        }>(`SELECT deleted_at, purge_after, share_epoch FROM artifacts WHERE id = ?`, artifactId);
        expect(row).toEqual({ deleted_at: null, purge_after: null, share_epoch: 1 });
        expect(
          await db.get(`SELECT binding_id FROM artifact_shares WHERE artifact_id = ?`, artifactId),
        ).toBeTruthy();
        expect(
          await db.all(
            `SELECT r2_key FROM artifact_media_gc WHERE source_artifact_id = ?`,
            artifactId,
          ),
        ).toEqual([]);
        expect(
          await db.all(
            `SELECT action FROM artifact_audit WHERE artifact_id = ? AND action IN ('share_revoked', 'artifact_deleted')`,
            artifactId,
          ),
        ).toEqual([]);
      };

      // 1) 撤销分享失败时整事务回滚。
      const failRevokeService = new ArtifactService({
        repo,
        shares: {
          ...baseShares,
          revokeForDeletedArtifact: async () => {
            throw new Error("revoke boom");
          },
        },
        lifecycle: baseLifecycle,
        publication: noopPublication,
        now: () => FIXED_NOW + 10,
        retentionMs: ARTIFACT_RETENTION_MS,
      });
      await expect(
        db.transaction((tx) => failRevokeService.delete(tx, artifactId)),
      ).rejects.toThrow("revoke boom");
      await expectCleanRollback();

      // 2) 审计写入失败时，已执行的 softDelete、分享撤销与 GC 入队也全部回滚。
      const failAuditService = new ArtifactService({
        repo,
        shares: baseShares,
        lifecycle: {
          ...baseLifecycle,
          recordAudit: async () => {
            throw new Error("audit boom");
          },
        },
        publication: noopPublication,
        now: () => FIXED_NOW + 15,
        retentionMs: ARTIFACT_RETENTION_MS,
      });
      await expect(db.transaction((tx) => failAuditService.delete(tx, artifactId))).rejects.toThrow(
        "audit boom",
      );
      await expectCleanRollback();

      // 3) 正常生产删除：写入 30 天 purge_after、撤销分享、GC 入队并写两条同时间戳审计。
      const deleteNow = FIXED_NOW + 20;
      const expectedPurgeAfter = deleteNow + ARTIFACT_RETENTION_MS;
      const service = new ArtifactService({
        repo,
        shares: baseShares,
        lifecycle: baseLifecycle,
        publication: noopPublication,
        now: () => deleteNow,
        retentionMs: ARTIFACT_RETENTION_MS,
      });

      expect(await db.transaction((tx) => service.delete(tx, artifactId))).toBe(true);
      // 4) 重复删除必须跳过撤销与审计，避免再次递增 share_epoch。
      expect(await db.transaction((tx) => service.delete(tx, artifactId))).toBe(false);

      const afterDelete = await db.get<{
        deleted_at: number | null;
        purge_after: number | null;
        share_epoch: number;
      }>(`SELECT deleted_at, purge_after, share_epoch FROM artifacts WHERE id = ?`, artifactId);
      expect(afterDelete).toEqual({
        deleted_at: deleteNow,
        purge_after: expectedPurgeAfter,
        share_epoch: 2,
      });
      expect(
        await db.get(`SELECT 1 FROM artifact_shares WHERE artifact_id = ?`, artifactId),
      ).toBeUndefined();
      const gcRows = await db.all<{
        r2_key: string;
        eligible_at: number;
        status: string;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT r2_key, eligible_at, status, created_at, updated_at FROM artifact_media_gc WHERE source_artifact_id = ?`,
        artifactId,
      );
      expect(gcRows).toEqual([
        {
          r2_key: r2Key,
          eligible_at: expectedPurgeAfter,
          status: "pending",
          created_at: deleteNow,
          updated_at: deleteNow,
        },
      ]);
      const audits = await db.all<{
        action: string;
        reason: string;
        share_epoch: number | null;
        occurred_at: number;
        detail_json: string;
      }>(
        `SELECT action, reason, share_epoch, occurred_at, detail_json
           FROM artifact_audit
          WHERE artifact_id = ? AND action IN ('share_revoked', 'artifact_deleted')
          ORDER BY rowid ASC`,
        artifactId,
      );
      expect(audits).toEqual([
        {
          action: "share_revoked",
          reason: "artifact_deleted",
          share_epoch: 2,
          occurred_at: deleteNow,
          detail_json: "{}",
        },
        {
          action: "artifact_deleted",
          reason: "user_delete",
          share_epoch: 2,
          occurred_at: deleteNow,
          detail_json: JSON.stringify({ purge_after: toIso(expectedPurgeAfter), media_count: 1 }),
        },
      ]);
    });
  });
});
