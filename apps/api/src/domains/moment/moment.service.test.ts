import type { CreateMomentRequest, Moment } from "@shiguang/shared/moments";
import { describe, expect, it, vi } from "vitest";
import type { SqliteExecutor } from "../../durable/sqlite";
import type { ApiError } from "../../lib/errors";
import { MomentService, type MomentCreateRepo } from "./moment.service";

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

const createSetup = (overrides: Partial<MomentCreateRepo> = {}) => {
  const order: string[] = [];
  const repo: MomentCreateRepo = {
    findByClientEventId: vi.fn(async () => null),
    findTombstonedByClientEventId: vi.fn(async () => null),
    getMoment: vi.fn(async (_tx, id) => {
      order.push(`getMoment:${id}`);
      return sampleMoment({ id });
    }),
    resolveOrCreateThreadId: vi.fn(async () => {
      order.push("resolveOrCreateThreadId");
      return "thr_1";
    }),
    insertMoment: vi.fn(async () => {
      order.push("insertMoment");
    }),
    touchThread: vi.fn(async () => {
      order.push("touchThread");
    }),
    insertAttachments: vi.fn(async () => {
      order.push("insertAttachments");
      return [{ id: "att_1", url: "https://example.com/post" }];
    }),
    consumePendingUploads: vi.fn(async () => {
      order.push("consumePendingUploads");
    }),
    replaceTags: vi.fn(async () => {
      order.push("replaceTags");
    }),
    rebuildFts: vi.fn(async () => {
      order.push("rebuildFts");
    }),
    ...overrides,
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
  const service = new MomentService({ repo, now, isValidMediaKey, extractDomain });
  return { service, repo, isValidMediaKey, extractDomain, now, tx, order };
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
    const { service, repo, isValidMediaKey, now, tx, order } = createSetup();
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
    expect(repo.consumePendingUploads).toHaveBeenCalledWith(tx, [VALID_KEY, "", "", ""]);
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
    const { service, repo, now, tx } = createSetup({
      findByClientEventId: vi.fn(async () => ({ id: "mom_existing", deleted_at: null })),
      getMoment: vi.fn(async () => existing),
    });

    const result = await service.create(tx, {
      content: "重试内容",
      client_event_id: "evt_dup_001",
    });

    expect(repo.findByClientEventId).toHaveBeenCalledWith(tx, "evt_dup_001");
    expect(repo.findTombstonedByClientEventId).not.toHaveBeenCalled();
    expect(repo.insertMoment).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(result).toEqual({
      moment: existing,
      linksToEnrich: [],
      deduplicated: true,
    });
  });

  it("rejects soft-deleted client_event_id as non-purged tombstone without writing", async () => {
    const { service, repo, now, tx } = createSetup({
      findByClientEventId: vi.fn(async () => ({ id: "mom_soft", deleted_at: FIXED_NOW - 1000 })),
    });

    const result = await service.create(tx, {
      content: "软删重试",
      client_event_id: "evt_soft_01",
    });

    expect(repo.findTombstonedByClientEventId).not.toHaveBeenCalled();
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
    const { service, repo, now, tx } = createSetup({
      findTombstonedByClientEventId: vi.fn(async () => ({ id: "mom_gone", purged: true })),
    });

    const result = await service.create(tx, {
      content: "已清除重试",
      client_event_id: "evt_purged_01",
    });

    expect(repo.findByClientEventId).toHaveBeenCalledWith(tx, "evt_purged_01");
    expect(repo.findTombstonedByClientEventId).toHaveBeenCalledWith(tx, "evt_purged_01");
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
