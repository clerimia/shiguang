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
  const repo: MomentCreateRepo = {
    createMoment: vi.fn(async () => ({
      moment: sampleMoment(),
      linksToEnrich: [{ id: "att_1", url: "https://example.com" }],
      deduplicated: false,
    })),
    ...overrides,
  };
  const isValidMediaKey = vi.fn((key: string) => key === VALID_KEY);
  const now = vi.fn(() => FIXED_NOW);
  const tx = {} as SqliteExecutor;
  const service = new MomentService({ repo, now, isValidMediaKey });
  return { service, repo, isValidMediaKey, now, tx };
};

describe("MomentService.create", () => {
  it("rejects empty content and attachments before touching the repository", async () => {
    const { service, repo, tx } = createSetup();

    for (const input of [{}, { content: "   " }, { content: "  ", attachments: [] }]) {
      await expect(service.create(tx, input as CreateMomentRequest)).rejects.toMatchObject({
        status: 400,
        code: "BAD_REQUEST",
        message: "内容或附件不能为空",
      } satisfies Partial<ApiError>);
    }

    expect(repo.createMoment).not.toHaveBeenCalled();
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
    expect(repo.createMoment).not.toHaveBeenCalled();

    isValidMediaKey.mockClear();
    await service.create(tx, {
      attachments: [{ kind: "link", url: "https://example.com/post" }],
    });
    expect(isValidMediaKey).not.toHaveBeenCalled();
    expect(repo.createMoment).toHaveBeenCalledTimes(1);
  });

  it("delegates normal create with tx, input, and injected clock timestamp", async () => {
    const { service, repo, isValidMediaKey, now, tx } = createSetup();
    const input: CreateMomentRequest = {
      content: "今天的思考",
      attachments: [{ kind: "image", r2_key: VALID_KEY }],
      client_event_id: "evt_normal_01",
    };

    const result = await service.create(tx, input);

    expect(isValidMediaKey).toHaveBeenCalledWith(VALID_KEY);
    expect(now).toHaveBeenCalledTimes(1);
    expect(repo.createMoment).toHaveBeenCalledWith(tx, input, FIXED_NOW);
    expect(result).toEqual({
      moment: sampleMoment(),
      linksToEnrich: [{ id: "att_1", url: "https://example.com" }],
      deduplicated: false,
    });
  });

  it("returns deduplicated existing moment verbatim", async () => {
    const existing = sampleMoment({ id: "mom_existing", client_event_id: "evt_dup_001" });
    const { service, repo, tx } = createSetup({
      createMoment: vi.fn(async () => ({
        moment: existing,
        linksToEnrich: [],
        deduplicated: true,
      })),
    });

    const result = await service.create(tx, {
      content: "重试内容",
      client_event_id: "evt_dup_001",
    });

    expect(repo.createMoment).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      moment: existing,
      linksToEnrich: [],
      deduplicated: true,
    });
  });

  it("returns tombstoned result verbatim so callers can map 410 or 200", async () => {
    const { service, repo, tx } = createSetup({
      createMoment: vi.fn<MomentCreateRepo["createMoment"]>(async () => ({
        moment: null,
        linksToEnrich: [],
        deduplicated: true,
        deleted: true,
        deletedId: "mom_gone",
        purged: true,
      })),
    });

    const result = await service.create(tx, {
      content: "已删除重试",
      client_event_id: "evt_deleted_01",
    });

    expect(repo.createMoment).toHaveBeenCalledTimes(1);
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
