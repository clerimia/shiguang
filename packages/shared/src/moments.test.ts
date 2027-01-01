import { describe, expect, it } from "vitest";
import * as root from "./index";
import * as moments from "./moments";

const now = "2026-11-10T08:00:00.000Z";

describe("@shiguang/shared/moments subpath parity", () => {
  it("re-exports the exact same Moment, Thread, Tag, and Capture schemas from root", () => {
    const schemaKeys = [
      "momentAttachmentKindSchema",
      "momentAttachmentSchema",
      "momentMediaAttachmentInputSchema",
      "momentLinkAttachmentInputSchema",
      "momentAttachmentInputSchema",
      "momentMediaUploadResponseSchema",
      "tagSchema",
      "createTagSchema",
      "updateTagSchema",
      "threadSummarySchema",
      "createThreadSchema",
      "updateThreadSchema",
      "momentSchema",
      "threadDetailSchema",
      "createMomentSchema",
      "updateMomentSchema",
      "momentListQuerySchema",
      "momentListResponseSchema",
      "momentCaptureRequestSchema",
      "momentCaptureSettingsSchema",
      "momentCaptureRotateResponseSchema",
    ] as const;

    expect(Object.keys(moments).sort()).toEqual([...schemaKeys].sort());
    for (const key of schemaKeys) {
      expect(moments[key]).toBe(root[key]);
    }
  });

  it("validates Moment, Thread, Tag, and Capture payloads identically across subpath and root", () => {
    const createPayload = {
      content: "  记录一条灵感  ",
      attachments: [
        { kind: "link" as const, url: "https://example.com/note", title: "Note" },
        { kind: "image" as const, r2_key: "moments/owner/pic.png" },
      ],
      tags: ["产品"],
      happened_at: now,
      pinned: true,
      thread_title: "灵感集",
      client_event_id: "evt_12345678",
    };
    expect(moments.createMomentSchema.parse(createPayload)).toEqual(
      root.createMomentSchema.parse(createPayload),
    );
    expect(moments.createMomentSchema.safeParse({ content: "   " }).success).toBe(false);
    expect(moments.createMomentSchema.safeParse({ client_event_id: "short" }).success).toBe(false);

    const queryPayload = { pinned: "false", kind: "link", tag: "产品" };
    expect(moments.momentListQuerySchema.parse(queryPayload)).toEqual(
      root.momentListQuerySchema.parse(queryPayload),
    );

    const capturePayload = { url: "https://example.com/clip", tags: ["剪藏"] };
    expect(moments.momentCaptureRequestSchema.parse(capturePayload)).toEqual(
      root.momentCaptureRequestSchema.parse(capturePayload),
    );
    expect(moments.momentCaptureRequestSchema.safeParse({}).success).toBe(false);

    const tag: moments.Tag = moments.tagSchema.parse({
      id: "tag_1",
      name: "产品",
      color_token: null,
      count: 1,
      created_at: now,
    });
    const thread: moments.ThreadSummary = moments.threadSummarySchema.parse({
      id: "thr_1",
      title: "灵感集",
      moment_count: 1,
      latest_happened_at: now,
      latest_preview: "记录一条灵感",
      created_at: now,
      updated_at: now,
    });
    const moment: moments.Moment = moments.momentSchema.parse({
      id: "mom_1",
      content: "记录一条灵感",
      thread_id: thread.id,
      thread_title: thread.title,
      thread_moment_count: 1,
      attachments: [],
      tags: [tag.name],
      pinned: true,
      happened_at: now,
      client_event_id: "evt_12345678",
      created_at: now,
      updated_at: now,
    });
    const detail: moments.ThreadDetail = moments.threadDetailSchema.parse({
      thread,
      items: [moment],
    });
    expect(detail).toEqual(root.threadDetailSchema.parse({ thread, items: [moment] }));
  });
});
