import type {
  AcceptedResponse,
  ArtifactRevision,
  ArtifactSummary,
  ChatSendRequest,
} from "@shiguang/shared";
import { describe, expect, it, vi } from "vitest";
import {
  formatArtifactHandoff,
  formatMomentHandoff,
  prepareChatHandoff,
  validateArtifactRefs,
  type ChatHandoffDeps,
  type ChatHandoffMoment,
  type ResolvedArtifactRef,
} from "./chat-handoff";

const ISO_T1 = "2027-01-01T08:00:00.000Z";
const ISO_T2 = "2027-01-01T09:30:00.000Z";

const sampleMoment = (overrides: Partial<ChatHandoffMoment> = {}): ChatHandoffMoment => ({
  id: "mom_1",
  happened_at: ISO_T1,
  content: "晨跑五公里",
  tags: ["运动", "日常"],
  attachment_summaries: ["[图片] run.png"],
  thread_title: null,
  ...overrides,
});

const sampleArtifact = (
  artifactOverrides: Partial<ArtifactSummary> = {},
  revisionOverrides: Partial<ArtifactRevision> = {},
): ResolvedArtifactRef => {
  const artifact: ArtifactSummary = {
    id: "art_1",
    title: "当前标题 v2",
    type: "document",
    mime_type: "text/markdown",
    language: null,
    current_version: 2,
    size_bytes: 120,
    summary: "",
    task_id: null,
    run_id: null,
    source_machine_id: null,
    source_machine_path: null,
    created_at: ISO_T1,
    updated_at: ISO_T2,
    ...artifactOverrides,
  };
  const revision: ArtifactRevision = {
    id: "arev_1",
    artifact_id: artifact.id,
    version: 1,
    title: "历史标题 v1",
    type: "document",
    language: null,
    summary: "",
    base_version: null,
    mime_type: "text/markdown",
    content_text: "# v1 内容",
    r2_key: null,
    download_url: `/api/artifacts/${artifact.id}/versions/1/download`,
    size_bytes: 12,
    sha256: null,
    change_note: "初始版本",
    task_id: null,
    run_id: null,
    source_machine_id: null,
    source_machine_path: null,
    created_at: ISO_T1,
    ...revisionOverrides,
  };
  return { artifact, revision };
};

const createDeps = (overrides: Partial<ChatHandoffDeps> = {}): ChatHandoffDeps => ({
  resolveMomentHandoff: vi.fn(async () => []),
  getArtifactRevision: vi.fn(async () => null),
  findSubmissionByRequest: vi.fn(async () => null),
  ...overrides,
});

const baseInput = (overrides: Partial<ChatSendRequest> = {}): ChatSendRequest => ({
  handoff_moment_ids: [],
  handoff_thread_ids: [],
  ...overrides,
});

describe("chat-handoff formatting", () => {
  it("formats moment handoff with thread title, tags, and attachment summaries", () => {
    const out = formatMomentHandoff([
      sampleMoment({ thread_title: "训练计划" }),
      sampleMoment({
        id: "mom_2",
        happened_at: ISO_T2,
        content: "喝了冰美式",
        tags: [],
        attachment_summaries: [],
      }),
    ]);
    expect(out).toBe(
      [
        `【拾光记录 1 · ${ISO_T1} · 线索：训练计划】`,
        "晨跑五公里",
        "  标签：#运动 #日常",
        "  附件：[图片] run.png",
        "",
        `【拾光记录 2 · ${ISO_T2}】`,
        "喝了冰美式",
      ].join("\n"),
    );
  });

  it("formats binary artifact revisions and truncates text content at 4000 characters", () => {
    const longText = "a".repeat(4050);
    const out = formatArtifactHandoff([
      sampleArtifact(
        { id: "art_text", title: "长文" },
        {
          version: 3,
          content_text: longText,
          download_url: "/api/artifacts/art_text/versions/3/download",
        },
      ),
      sampleArtifact(
        { id: "art_bin", title: "压缩包", type: "file", mime_type: "application/zip" },
        {
          version: 1,
          content_text: null,
          mime_type: "application/zip",
          size_bytes: 2048,
          download_url: "/api/artifacts/art_bin/versions/1/download",
        },
      ),
    ]);
    expect(out).toContain(`【引用产出物 1 · 长文 (id=art_text, v3)】\n${"a".repeat(3999)}…`);
    expect(out).toContain(
      "【引用产出物 2 · 压缩包 (id=art_bin, v1)】\n（二进制文件 application/zip，2048 bytes，下载：/api/artifacts/art_bin/versions/1/download）",
    );
  });

  // 已知缺陷边界观测（DEF-02），非长期预期行为：
  // 现状 formatArtifactHandoff 读取主表当前头 detail.artifact.title，而非锁定版本 revision.title。
  it("DEF-02 status-quo boundary: renders head artifact.title instead of pinned revision.title", () => {
    const pinnedV1 = sampleArtifact(
      { id: "art_1", title: "重命名后的 v2 标题", current_version: 2 },
      { version: 1, title: "v1 原始标题", content_text: "旧版正文" },
    );
    const out = formatArtifactHandoff([pinnedV1]);
    expect(out).toBe("【引用产出物 1 · 重命名后的 v2 标题 (id=art_1, v1)】\n旧版正文");
    expect(out).not.toContain("v1 原始标题");
  });
});

describe("validateArtifactRefs", () => {
  it("deduplicates artifact_id:version pairs before resolving and preserves order", async () => {
    const v1 = sampleArtifact({ id: "art_1", title: "报告" }, { version: 1, content_text: "v1" });
    const v2 = sampleArtifact({ id: "art_1", title: "报告" }, { version: 2, content_text: "v2" });
    const getArtifactRevision = vi.fn(async (id: string, version: number) =>
      id === "art_1" && version === 1 ? v1 : id === "art_1" && version === 2 ? v2 : null,
    );

    const resolved = await validateArtifactRefs(
      [
        { artifact_id: "art_1", version: 2 },
        { artifact_id: "art_1", version: 1 },
        { artifact_id: "art_1", version: 2 },
      ],
      getArtifactRevision,
    );

    expect(getArtifactRevision).toHaveBeenCalledTimes(2);
    expect(getArtifactRevision).toHaveBeenNthCalledWith(1, "art_1", 2);
    expect(getArtifactRevision).toHaveBeenNthCalledWith(2, "art_1", 1);
    expect(resolved).toEqual([v2, v1]);
  });

  it("throws 400 when any referenced artifact version is missing", async () => {
    const getArtifactRevision = vi.fn(async () => null);
    await expect(
      validateArtifactRefs([{ artifact_id: "art_missing", version: 1 }], getArtifactRevision),
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "引用的交付版本已失效，请移除后重试",
    });
  });
});

describe("prepareChatHandoff", () => {
  it("rejects empty messages without calling any port", async () => {
    const deps = createDeps();
    await expect(prepareChatHandoff(baseInput({ text: "   " }), deps)).rejects.toMatchObject({
      status: 400,
      code: "EMPTY_MESSAGE",
      message: "消息不能为空",
    });
    expect(deps.resolveMomentHandoff).not.toHaveBeenCalled();
    expect(deps.getArtifactRevision).not.toHaveBeenCalled();
    expect(deps.findSubmissionByRequest).not.toHaveBeenCalled();
  });

  it("prepares a single moment handoff with default display and moment_handoff trigger", async () => {
    const moment = sampleMoment({ id: "mom_1", tags: ["想法"], attachment_summaries: [] });
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => [moment]),
    });

    const result = await prepareChatHandoff(
      baseInput({ handoff_moment_ids: ["mom_1", "mom_1"], client_event_id: "evt_1" }),
      deps,
    );

    expect(deps.resolveMomentHandoff).toHaveBeenCalledWith(["mom_1"], []);
    expect(result).toMatchObject({
      kind: "ready",
      channel: "web",
      requestId: "chat:web:evt_1",
      display: "想和你聊聊这 1 条拾光记录。",
      triggerType: "moment_handoff",
      momentIds: ["mom_1"],
      artifactRefs: [],
      observedArtifactHeads: {},
    });
    if (result.kind === "ready") {
      expect(result.modelContent).toContain(
        "以下是用户本次选中的拾光记录（按发生时间排序，只读事实源）：",
      );
      expect(result.modelContent).toContain("晨跑五公里");
    }
  });

  it("prepares a thread-only handoff using thread count display", async () => {
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => [
        sampleMoment({ id: "mom_1", thread_title: "项目复盘" }),
        sampleMoment({ id: "mom_2", happened_at: ISO_T2, thread_title: "项目复盘" }),
      ]),
    });

    const result = await prepareChatHandoff(
      baseInput({ handoff_thread_ids: ["thr_1", "thr_1"], channel: "feishu" }),
      deps,
    );

    expect(deps.resolveMomentHandoff).toHaveBeenCalledWith([], ["thr_1"]);
    expect(result).toMatchObject({
      kind: "ready",
      channel: "feishu",
      display: "想和你聊聊这 1 条拾光线索。",
      triggerType: "moment_handoff",
      momentIds: ["mom_1", "mom_2"],
    });
    if (result.kind === "ready") {
      expect(result.requestId).toMatch(/^chat:feishu:client_/);
      expect(result.modelContent).toContain("线索：项目复盘");
    }
  });

  it("prepares a pinned artifact-only handoff with user_message trigger", async () => {
    const pinned = sampleArtifact(
      { id: "art_9", title: "周报" },
      { version: 2, content_text: "正文" },
    );
    const deps = createDeps({
      getArtifactRevision: vi.fn(async () => pinned),
    });

    const result = await prepareChatHandoff(
      baseInput({
        artifact_refs: [
          { artifact_id: "art_9", version: 2 },
          { artifact_id: "art_9", version: 2 },
        ],
      }),
      deps,
    );

    expect(deps.getArtifactRevision).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      kind: "ready",
      channel: "web",
      display: "请结合这 1 份交付继续。",
      triggerType: "user_message",
      momentIds: [],
      artifactRefs: [{ artifact_id: "art_9", version: 2 }],
      observedArtifactHeads: { art_9: 2 },
    });
    if (result.kind === "ready") {
      expect(result.modelContent).toContain("以下是用户本次引用的交付：");
      expect(result.modelContent).toContain("【引用产出物 1 · 周报 (id=art_9, v2)】\n正文");
    }
  });

  it("prepares mixed text, moment, thread, and artifact references in order", async () => {
    const pinned = sampleArtifact(
      { id: "art_mix", title: "方案" },
      { version: 1, content_text: "内容" },
    );
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => [
        sampleMoment({ id: "mom_mix", thread_title: "方案线索" }),
      ]),
      getArtifactRevision: vi.fn(async () => pinned),
    });

    const result = await prepareChatHandoff(
      baseInput({
        text: "  帮我对比这两份  ",
        handoff_moment_ids: ["mom_mix"],
        handoff_thread_ids: ["thr_mix"],
        artifact_refs: [{ artifact_id: "art_mix", version: 1 }],
        client_event_id: "evt_mix",
      }),
      deps,
    );

    expect(result.kind).toBe("ready");
    if (result.kind === "ready") {
      expect(result.display).toBe("帮我对比这两份");
      expect(result.triggerType).toBe("moment_handoff");
      const momentIdx = result.modelContent.indexOf("以下是用户本次选中的拾光记录");
      const artifactIdx = result.modelContent.indexOf("以下是用户本次引用的交付");
      expect(momentIdx).toBeGreaterThan(0);
      expect(artifactIdx).toBeGreaterThan(momentIdx);
    }
  });

  it("returns original receipt when a referenced moment is missing and client_event_id hits", async () => {
    const receipt: AcceptedResponse = {
      accepted: true,
      event_id: "sub_42",
      session_id: "task_web",
    };
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => null),
      findSubmissionByRequest: vi.fn(async () => receipt),
    });

    const result = await prepareChatHandoff(
      baseInput({ handoff_moment_ids: ["mom_deleted"], client_event_id: "evt_retry" }),
      deps,
    );

    expect(deps.findSubmissionByRequest).toHaveBeenCalledWith("web", "chat:web:evt_retry");
    expect(deps.getArtifactRevision).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: "accepted", response: receipt });
  });

  it("throws 400 on a new request when referenced moment is missing even after checking receipt", async () => {
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => null),
      findSubmissionByRequest: vi.fn(async () => null),
    });

    await expect(
      prepareChatHandoff(
        baseInput({ handoff_moment_ids: ["mom_deleted"], client_event_id: "evt_new" }),
        deps,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "引用的记录或线索已失效或为空，请移除后重试",
    });
    expect(deps.findSubmissionByRequest).toHaveBeenCalledWith("web", "chat:web:evt_new");
  });

  it("does not query receipt lookup when missing moment has no client_event_id", async () => {
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => null),
    });

    await expect(
      prepareChatHandoff(baseInput({ handoff_moment_ids: ["mom_deleted"] }), deps),
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
    });
    expect(deps.findSubmissionByRequest).not.toHaveBeenCalled();
  });

  it("rejects new request with deleted artifact revision and no client_event_id without receipt lookup", async () => {
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => []),
      getArtifactRevision: vi.fn(async () => null),
    });

    await expect(
      prepareChatHandoff(
        baseInput({ artifact_refs: [{ artifact_id: "art_deleted", version: 1 }] }),
        deps,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "引用的交付版本已失效，请移除后重试",
    });
    expect(deps.findSubmissionByRequest).not.toHaveBeenCalled();
  });

  // 已知缺陷边界观测（DEF-03），非长期预期行为：
  // 现状缺失交付版本时直接抛出 400，未先查询 findSubmissionByRequest 回放已受理回执。
  it("DEF-03 status-quo boundary: throws 400 on deleted artifact revision before checking submissionByRequest", async () => {
    const receipt: AcceptedResponse = {
      accepted: true,
      event_id: "sub_99",
      session_id: "task_web",
    };
    const deps = createDeps({
      resolveMomentHandoff: vi.fn(async () => []),
      getArtifactRevision: vi.fn(async () => null),
      findSubmissionByRequest: vi.fn(async () => receipt),
    });

    await expect(
      prepareChatHandoff(
        baseInput({
          artifact_refs: [{ artifact_id: "art_deleted", version: 1 }],
          client_event_id: "evt_art_retry",
        }),
        deps,
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "引用的交付版本已失效，请移除后重试",
    });
    expect(deps.findSubmissionByRequest).not.toHaveBeenCalled();
  });
});
