import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { ArtifactDetail, ArtifactShareState } from "@shiguang/shared";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  createArtifactShare,
  revokeArtifactShareForDeletedArtifact,
  type PublicArtifactShare,
} from "../../durable/artifact-shares";
import { publishArtifactRecord, softDeleteArtifactRecord } from "../../durable/repos/artifacts";
import type { SqliteExecutor } from "../../durable/sqlite";
import type { Env } from "../../env";
import {
  ArtifactService,
  type ArtifactDeleteRepo,
  type ArtifactLifecyclePort,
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
  repoOverrides: Partial<ArtifactDeleteRepo> = {},
  shareOverrides: Partial<ArtifactSharePort> = {},
  lifecycleOverrides: Partial<ArtifactLifecyclePort> = {},
) => {
  const order: string[] = [];
  const repo: ArtifactDeleteRepo = {
    softDelete: vi.fn(async () => {
      order.push("softDelete");
      return true;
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
    deleteWithLifecycle: vi.fn(async () => true),
    restoreWithLifecycle: vi.fn(async (_tx, id) => ({
      status: "restored" as const,
      artifact: sampleDetail(id),
      alreadyActive: false,
    })),
    ...lifecycleOverrides,
  };
  const now = vi.fn(() => FIXED_NOW);
  const tx = {} as SqliteExecutor;
  const service = new ArtifactService({ repo, shares, lifecycle, now });
  return { service, repo, shares, lifecycle, now, tx, order };
};

describe("ArtifactService.deleteWithShareRevocation", () => {
  it("soft-deletes first and revokes shares in the same transaction with the same clock", async () => {
    const { service, repo, shares, now, tx, order } = createSetup();

    expect(await service.deleteWithShareRevocation(tx, "art_1")).toBe(true);
    expect(now).toHaveBeenCalledTimes(1);
    expect(repo.softDelete).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW);
    expect(shares.revokeForDeletedArtifact).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW);
    expect(order).toEqual(["softDelete", "revokeForDeletedArtifact"]);
  });

  it("skips share revocation when the artifact is already deleted or missing", async () => {
    const { service, repo, shares, tx } = createSetup({
      softDelete: vi.fn(async () => false),
    });

    expect(await service.deleteWithShareRevocation(tx, "art_missing")).toBe(false);
    expect(repo.softDelete).toHaveBeenCalledWith(tx, "art_missing", FIXED_NOW);
    expect(shares.revokeForDeletedArtifact).not.toHaveBeenCalled();
  });

  it("propagates revocation errors so the outer transaction rolls back", async () => {
    const { service, shares, tx } = createSetup(
      {},
      {
        revokeForDeletedArtifact: vi.fn(async () => {
          throw new Error("share revoke failed");
        }),
      },
    );

    await expect(service.deleteWithShareRevocation(tx, "art_1")).rejects.toThrow(
      "share revoke failed",
    );
    expect(shares.revokeForDeletedArtifact).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW);
  });
});

describe("ArtifactService share and lifecycle delegation", () => {
  it("passes the injected clock to lifecycle delete, restore, and share mutations", async () => {
    const { service, lifecycle, shares, now, tx } = createSetup();

    expect(await service.deleteWithLifecycle(tx, "art_1")).toBe(true);
    expect(lifecycle.deleteWithLifecycle).toHaveBeenCalledWith(tx, "art_1", FIXED_NOW);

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
    expect(now).toHaveBeenCalledTimes(5);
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

describe("softDeleteArtifactRecord + ArtifactService SQLite atomicity", () => {
  it("revokes active share with matching timestamp, stays idempotent on repeat delete, and rolls back on failure", async () => {
    const bindings = env as unknown as Env;
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const published = await publishArtifactRecord(
        db,
        { title: "原子删除测试", type: "document", contentText: "hello", sizeBytes: 5 },
        FIXED_NOW,
      );
      const artifactId = published.artifact.id;
      const created = await createArtifactShare(
        db,
        { artifactId, version: 1, expectedShareEpoch: 0, tokenHash: "tok_hash_atomic_1" },
        FIXED_NOW + 1,
      );
      expect("share" in created && created.share).toBeTruthy();

      const noopLifecycle: ArtifactLifecyclePort = {
        deleteWithLifecycle: async () => false,
        restoreWithLifecycle: async () => ({ status: "not_found" }),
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

      const failingService = new ArtifactService({
        repo: { softDelete: softDeleteArtifactRecord },
        shares: {
          ...baseShares,
          revokeForDeletedArtifact: async () => {
            throw new Error("boom");
          },
        },
        lifecycle: noopLifecycle,
        now: () => FIXED_NOW + 10,
      });

      await expect(
        db.transaction((tx) => failingService.deleteWithShareRevocation(tx, artifactId)),
      ).rejects.toThrow("boom");

      // 撤销失败必须整事务回滚：记录仍存活且分享绑定未被删除。
      const afterRollback = await db.get<{ deleted_at: number | null; share_epoch: number }>(
        `SELECT deleted_at, share_epoch FROM artifacts WHERE id = ?`,
        artifactId,
      );
      expect(afterRollback).toEqual({ deleted_at: null, share_epoch: 1 });
      const activeShare = await db.get<{ binding_id: string }>(
        `SELECT binding_id FROM artifact_shares WHERE artifact_id = ?`,
        artifactId,
      );
      expect(activeShare).toBeTruthy();

      const deleteNow = FIXED_NOW + 20;
      const service = new ArtifactService({
        repo: { softDelete: softDeleteArtifactRecord },
        shares: baseShares,
        lifecycle: noopLifecycle,
        now: () => deleteNow,
      });

      expect(await db.transaction((tx) => service.deleteWithShareRevocation(tx, artifactId))).toBe(
        true,
      );
      // 重复删除必须跳过撤销，避免再次递增 share_epoch 或写入重复审计。
      expect(await db.transaction((tx) => service.deleteWithShareRevocation(tx, artifactId))).toBe(
        false,
      );

      const afterDelete = await db.get<{ deleted_at: number | null; share_epoch: number }>(
        `SELECT deleted_at, share_epoch FROM artifacts WHERE id = ?`,
        artifactId,
      );
      expect(afterDelete).toEqual({ deleted_at: deleteNow, share_epoch: 2 });
      expect(
        await db.get(`SELECT 1 FROM artifact_shares WHERE artifact_id = ?`, artifactId),
      ).toBeUndefined();
      const audits = await db.all<{ action: string; reason: string; occurred_at: number }>(
        `SELECT action, reason, occurred_at FROM artifact_audit WHERE artifact_id = ? AND action = 'share_revoked'`,
        artifactId,
      );
      expect(audits).toEqual([
        { action: "share_revoked", reason: "artifact_deleted", occurred_at: deleteNow },
      ]);
    });
  });
});
