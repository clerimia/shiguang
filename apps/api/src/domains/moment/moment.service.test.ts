import type { CreateMomentRequest, Moment } from "@shiguang/shared/moments";
import { describe, expect, it, vi } from "vitest";
import type { SqliteExecutor } from "../../durable/sqlite";
import type { ApiError } from "../../lib/errors";
import {
  MomentService,
  type MomentLifecycleRepo,
  type MomentMutableRow,
  type MomentRepo,
} from "./moment.service";

const VALID_KEY = "moments/owner/11111111-1111-4111-8111-111111111111.png";
const FIXED_NOW = 1_760_000_000_000;
const ISO_NOW = new Date(FIXED_NOW).toISOString();

const sampleMoment = (overrides: Partial<Moment> = {}): Moment => ({
  id: "mom_1",
  content: "一条记录",
  thread_id: null,
  thread_title: null,
  thread_moment_count: 0,
  attachments: [],
  tags: [],
  pinned: false,
  happened_at: ISO_NOW,
  client_event_id: null,
  created_at: ISO_NOW,
  updated_at: ISO_NOW,
  ...overrides,
});

const sampleRow = (overrides: Partial<MomentMutableRow> = {}): MomentMutableRow => ({
  id: "mom_1",
  content: "原始内容",
  happened_at: FIXED_NOW - 5_000,
  pinned: 0,
  thread_id: "thr_old",
  deleted_at: null,
  ...overrides,
});

const createSetup = (
  repoOverrides: Partial<MomentRepo> = {},
  lifecycleOverrides: Partial<MomentLifecycleRepo> = {},
) => {
  const order: string[] = [];
  const repo: MomentRepo = {
    findByClientEventId: vi.fn(async () => null),
    getMomentRow: vi.fn(async (_tx, id) => sampleRow({ id })),
    getMoment: vi.fn(async (_tx, id) => {
      order.push(`getMoment:${id}`);
      return sampleMoment({ id });
    }),
    resolveOrCreateThreadId: vi.fn(async () => {
      order.push("resolveOrCreateThreadId");
      return "thr_1";
    }),
    findActiveThreadId: vi.fn(async (_tx, id) => (id === "thr_active" ? id : null)),
    insertMoment: vi.fn(async () => {
      order.push("insertMoment");
    }),
    updateMomentRow: vi.fn(async () => {
      order.push("updateMomentRow");
    }),
    touchThread: vi.fn(async () => {
      order.push("touchThread");
    }),
    listLinkAttachments: vi.fn(async () => []),
    deleteAttachments: vi.fn(async () => {
      order.push("deleteAttachments");
    }),
    insertAttachments: vi.fn(async () => {
      order.push("insertAttachments");
      return [{ id: "att_1", url: "https://example.com/post" }];
    }),
    appendLinkAttachments: vi.fn(async () => {
      order.push("appendLinkAttachments");
    }),
    getAttachmentPreview: vi.fn(async () => null),
    updateAttachmentPreview: vi.fn(async () => {
      order.push("updateAttachmentPreview");
    }),
    listTagNames: vi.fn(async () => []),
    replaceTags: vi.fn(async () => {
      order.push("replaceTags");
    }),
    rebuildFts: vi.fn(async () => {
      order.push("rebuildFts");
    }),
    ...repoOverrides,
  };
  const lifecycle: MomentLifecycleRepo = {
    findTombstonedByClientEventId: vi.fn(async () => null),
    consumePendingUploads: vi.fn(async () => {
      order.push("consumePendingUploads");
    }),
    deleteMoment: vi.fn(async () => true),
    restoreMoment: vi.fn(async (_tx, id) => ({
      status: "restored" as const,
      moment: sampleMoment({ id }),
      alreadyActive: false,
    })),
    ...lifecycleOverrides,
  };
  const isValidMediaKey = vi.fn((key: string) => key === VALID_KEY);
  const extractDomain = vi.fn((url: string) => {
    try {
      return new URL(url).hostname;
    } catch {
      return null;
    }
  });
  const now = vi.fn(() => FIXED_NOW);
  const tx = {} as SqliteExecutor;
  const service = new MomentService({ repo, lifecycle, now, isValidMediaKey, extractDomain });
  return { service, repo, lifecycle, isValidMediaKey, extractDomain, now, tx, order };
};

describe("MomentService.create", () => {
  it("rejects empty content and attachments before touching the repository", async () => {
    const { service, repo, tx } = createSetup();
    const invalidInputs: CreateMomentRequest[] = [
      {},
      { content: "   " },
      { content: "  ", attachments: [] },
    ];

    for (const input of invalidInputs) {
      await expect(service.create(tx, input)).rejects.toMatchObject({
        status: 400,
        code: "BAD_REQUEST",
        message: "内容或附件不能为空",
      } satisfies Partial<ApiError>);
    }

    expect(repo.findByClientEventId).not.toHaveBeenCalled();
    expect(repo.insertMoment).not.toHaveBeenCalled();
  });

  it("rejects invalid non-link media keys and skips key validation for links", async () => {
    const { service, repo, isValidMediaKey, tx } = createSetup();

    await expect(
      service.create(tx, {
        attachments: [{ kind: "image", r2_key: "moments/other/evil.png" }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "附件引用不合法",
    } satisfies Partial<ApiError>);
    expect(isValidMediaKey).toHaveBeenCalledWith("moments/other/evil.png");
    expect(repo.insertMoment).not.toHaveBeenCalled();

    isValidMediaKey.mockClear();
    await service.create(tx, {
      attachments: [{ kind: "link", url: "https://example.com/post" }],
    });
    expect(isValidMediaKey).not.toHaveBeenCalled();
    expect(repo.insertMoment).toHaveBeenCalledTimes(1);
  });

  it("extracts inline tags and bare URLs, deduplicates attachments, and writes in order", async () => {
    const { service, repo, lifecycle, isValidMediaKey, now, tx, order } = createSetup();
    const happenedAt = "2026-11-10T08:00:00.000Z";
    const result = await service.create(tx, {
      content:
        "  阅读 https://example.com/post#anchor-only #思考，以及 https://example.com/post。  ",
      attachments: [
        { kind: "image", r2_key: VALID_KEY },
        { kind: "image", r2_key: VALID_KEY },
        { kind: "link", url: "https://example.com/explicit", title: " Explicit " },
      ],
      tags: ["阅读"],
      happened_at: happenedAt,
      pinned: true,
      thread_title: "阅读记录",
      client_event_id: "evt_normal_01",
    });

    expect(isValidMediaKey).toHaveBeenCalledWith(VALID_KEY);
    expect(now).toHaveBeenCalledTimes(1);
    expect(repo.insertMoment).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        id: expect.stringMatching(/^mom_/),
        content: "阅读 https://example.com/post#anchor-only #思考，以及 https://example.com/post。",
        happenedAt: Date.parse(happenedAt),
        pinned: 1,
        threadId: "thr_1",
        clientEventId: "evt_normal_01",
        now: FIXED_NOW,
      }),
    );
    expect(repo.insertAttachments).toHaveBeenCalledWith(
      tx,
      expect.stringMatching(/^mom_/),
      [
        expect.objectContaining({ kind: "image", r2_key: VALID_KEY }),
        expect.objectContaining({
          kind: "link",
          url: "https://example.com/explicit",
          title: "Explicit",
          domain: "example.com",
        }),
        expect.objectContaining({
          kind: "link",
          url: "https://example.com/post#anchor-only",
          title: null,
          domain: "example.com",
        }),
        expect.objectContaining({
          kind: "link",
          url: "https://example.com/post",
          title: null,
          domain: "example.com",
        }),
      ],
      FIXED_NOW,
    );
    expect(lifecycle.consumePendingUploads).toHaveBeenCalledWith(tx, [VALID_KEY, "", "", ""]);
    expect(repo.replaceTags).toHaveBeenCalledWith(
      tx,
      expect.stringMatching(/^mom_/),
      ["阅读", "思考"],
      FIXED_NOW,
    );
    expect(order).toEqual([
      "resolveOrCreateThreadId",
      "insertMoment",
      "touchThread",
      "insertAttachments",
      "consumePendingUploads",
      "replaceTags",
      "rebuildFts",
      expect.stringMatching(/^getMoment:mom_/),
    ]);
    expect(result.deduplicated).toBe(false);
    expect(result.linksToEnrich).toEqual([{ id: "att_1", url: "https://example.com/post" }]);
  });

  it("deduplicates live client_event_id without writing or checking tombstones", async () => {
    const existing = sampleMoment({ id: "mom_existing", client_event_id: "evt_dup_001" });
    const { service, repo, lifecycle, now, tx } = createSetup({
      findByClientEventId: vi.fn(async () => ({ id: "mom_existing", deleted_at: null })),
      getMoment: vi.fn(async () => existing),
    });

    const result = await service.create(tx, {
      content: "重试内容",
      client_event_id: "evt_dup_001",
    });

    expect(repo.findByClientEventId).toHaveBeenCalledWith(tx, "evt_dup_001");
    expect(lifecycle.findTombstonedByClientEventId).not.toHaveBeenCalled();
    expect(repo.insertMoment).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(result).toEqual({
      moment: existing,
      linksToEnrich: [],
      deduplicated: true,
    });
  });

  it("rejects soft-deleted client_event_id as non-purged tombstone without writing", async () => {
    const { service, repo, lifecycle, now, tx } = createSetup({
      findByClientEventId: vi.fn(async () => ({ id: "mom_soft", deleted_at: FIXED_NOW - 1000 })),
    });

    const result = await service.create(tx, {
      content: "软删重试",
      client_event_id: "evt_soft_01",
    });

    expect(lifecycle.findTombstonedByClientEventId).not.toHaveBeenCalled();
    expect(repo.insertMoment).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(result).toEqual({
      moment: null,
      linksToEnrich: [],
      deduplicated: true,
      deleted: true,
      deletedId: "mom_soft",
      purged: false,
    });
  });

  it("rejects purged tombstone client_event_id without writing", async () => {
    const { service, repo, lifecycle, now, tx } = createSetup(
      {},
      { findTombstonedByClientEventId: vi.fn(async () => ({ id: "mom_gone", purged: true })) },
    );

    const result = await service.create(tx, {
      content: "已清除重试",
      client_event_id: "evt_purged_01",
    });

    expect(repo.findByClientEventId).toHaveBeenCalledWith(tx, "evt_purged_01");
    expect(lifecycle.findTombstonedByClientEventId).toHaveBeenCalledWith(tx, "evt_purged_01");
    expect(repo.insertMoment).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(result).toEqual({
      moment: null,
      linksToEnrich: [],
      deduplicated: true,
      deleted: true,
      deletedId: "mom_gone",
      purged: true,
    });
  });
});

describe("MomentService.update", () => {
  it("validates attachments before reading the moment row", async () => {
    const { service, repo, tx } = createSetup();

    await expect(
      service.update(tx, "mom_1", {
        attachments: [{ kind: "image", r2_key: "moments/other/bad.png" }],
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "附件引用不合法",
    } satisfies Partial<ApiError>);
    expect(repo.getMomentRow).not.toHaveBeenCalled();
  });

  it("returns null when the moment does not exist or is soft-deleted", async () => {
    const missing = createSetup({ getMomentRow: vi.fn(async () => null) });
    expect(await missing.service.update(missing.tx, "mom_missing", { content: "hi" })).toBeNull();
    expect(missing.repo.updateMomentRow).not.toHaveBeenCalled();

    const deleted = createSetup({
      getMomentRow: vi.fn(async () => sampleRow({ deleted_at: FIXED_NOW - 1 })),
    });
    expect(await deleted.service.update(deleted.tx, "mom_del", { content: "hi" })).toBeNull();
    expect(deleted.repo.updateMomentRow).not.toHaveBeenCalled();
  });

  it("replaces attachments while preserving fetched titles for identical URLs", async () => {
    const { service, repo, lifecycle, tx, order } = createSetup({
      listLinkAttachments: vi.fn(async () => [
        { url: "https://example.com/keep", title: "已有标题" },
        { url: "https://example.com/empty", title: null },
      ]),
    });

    await service.update(tx, "mom_1", {
      content: "  补充 https://example.com/keep  ",
      pinned: true,
      thread_id: "thr_active",
      attachments: [
        { kind: "image", r2_key: VALID_KEY },
        { kind: "link", url: "https://example.com/keep" },
        { kind: "link", url: "https://example.com/new" },
      ],
      tags: ["显式标签"],
    });

    expect(repo.updateMomentRow).toHaveBeenCalledWith(tx, {
      id: "mom_1",
      content: "补充 https://example.com/keep",
      happenedAt: FIXED_NOW - 5_000,
      pinned: 1,
      threadId: "thr_active",
      now: FIXED_NOW,
    });
    expect(repo.insertAttachments).toHaveBeenCalledWith(
      tx,
      "mom_1",
      [
        expect.objectContaining({ kind: "image", r2_key: VALID_KEY }),
        expect.objectContaining({
          kind: "link",
          url: "https://example.com/keep",
          title: "已有标题",
          domain: "example.com",
        }),
        expect.objectContaining({
          kind: "link",
          url: "https://example.com/new",
          title: null,
          domain: "example.com",
        }),
      ],
      FIXED_NOW,
    );
    expect(lifecycle.consumePendingUploads).toHaveBeenCalledWith(tx, [VALID_KEY, "", ""]);
    expect(repo.replaceTags).toHaveBeenCalledWith(tx, "mom_1", ["显式标签"], FIXED_NOW);
    expect(repo.touchThread).toHaveBeenCalledWith(tx, "thr_active", FIXED_NOW);
    expect(order).toEqual([
      "updateMomentRow",
      "deleteAttachments",
      "insertAttachments",
      "consumePendingUploads",
      "replaceTags",
      "touchThread",
      "rebuildFts",
      "getMoment:mom_1",
    ]);
  });

  it("appends only new bare URLs, merges inline tags, and clears inactive thread references", async () => {
    const { service, repo, tx } = createSetup({
      listLinkAttachments: vi.fn(async () => [{ url: "https://example.com/old", title: "旧标题" }]),
      listTagNames: vi.fn(async () => ["旧标签"]),
    });

    const result = await service.update(tx, "mom_1", {
      content: "参考 https://example.com/old 和 https://example.com/new #新标签",
      thread_id: "thr_deleted",
      happened_at: "invalid-timestamp",
    });

    expect(repo.updateMomentRow).toHaveBeenCalledWith(tx, {
      id: "mom_1",
      content: "参考 https://example.com/old 和 https://example.com/new #新标签",
      happenedAt: FIXED_NOW - 5_000,
      pinned: 0,
      threadId: null,
      now: FIXED_NOW,
    });
    expect(repo.deleteAttachments).not.toHaveBeenCalled();
    expect(repo.appendLinkAttachments).toHaveBeenCalledWith(
      tx,
      "mom_1",
      [
        {
          id: expect.stringMatching(/^att_/),
          url: "https://example.com/new",
          domain: "example.com",
        },
      ],
      FIXED_NOW,
    );
    expect(repo.replaceTags).toHaveBeenCalledWith(tx, "mom_1", ["旧标签", "新标签"], FIXED_NOW);
    expect(repo.touchThread).not.toHaveBeenCalled();
    expect(result?.linksToEnrich).toEqual([
      { id: expect.stringMatching(/^att_/), url: "https://example.com/new" },
    ]);
  });
});

describe("MomentService.applyLinkPreview", () => {
  it("returns false when the attachment is missing", async () => {
    const { service, repo, tx } = createSetup();
    expect(
      await service.applyLinkPreview(tx, "att_missing", { title: "Title", domain: "example.com" }),
    ).toEqual({ updated: false, momentId: null });
    expect(repo.updateAttachmentPreview).not.toHaveBeenCalled();
  });

  it("preserves existing non-empty fields and skips updates when nothing changes", async () => {
    const unchanged = createSetup({
      getAttachmentPreview: vi.fn(async () => ({
        moment_id: "mom_1",
        title: "原标题",
        domain: "example.com",
      })),
    });
    expect(
      await unchanged.service.applyLinkPreview(unchanged.tx, "att_1", {
        title: "新标题",
        domain: "other.com",
      }),
    ).toEqual({ updated: false, momentId: "mom_1" });
    expect(unchanged.repo.updateAttachmentPreview).not.toHaveBeenCalled();
    expect(unchanged.repo.rebuildFts).not.toHaveBeenCalled();

    const backfill = createSetup({
      getAttachmentPreview: vi.fn(async () => ({
        moment_id: "mom_1",
        title: null,
        domain: "example.com",
      })),
    });
    expect(
      await backfill.service.applyLinkPreview(backfill.tx, "att_1", {
        title: "抓到的标题",
        domain: "other.com",
      }),
    ).toEqual({ updated: true, momentId: "mom_1" });
    expect(backfill.repo.updateAttachmentPreview).toHaveBeenCalledWith(backfill.tx, "att_1", {
      title: "抓到的标题",
      domain: "example.com",
    });
    expect(backfill.repo.rebuildFts).toHaveBeenCalledWith(backfill.tx, "mom_1");
  });
});

describe("MomentService lifecycle delegation", () => {
  it("delegates delete and restore with the injected clock", async () => {
    const { service, lifecycle, now, tx } = createSetup();
    expect(await service.delete(tx, "mom_1")).toBe(true);
    expect(lifecycle.deleteMoment).toHaveBeenCalledWith(tx, "mom_1", FIXED_NOW);

    const restored = await service.restore(tx, "mom_1");
    expect(lifecycle.restoreMoment).toHaveBeenCalledWith(tx, "mom_1", FIXED_NOW);
    expect(restored.status).toBe("restored");
    expect(now).toHaveBeenCalledTimes(2);
  });
});
