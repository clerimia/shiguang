import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  streamCaptureRotateResponseSchema,
  streamCaptureSettingsSchema,
  streamEntrySchema,
  streamListResponseSchema,
  streamTagSchema,
  streamThreadDetailSchema,
  streamThreadSummarySchema,
} from "@shiguang/shared";
import { UserInputEntry } from "../src/agent/pi-extension";
import { getChannelRoot } from "../src/durable/repos/triggers";
import { migrateStreamChronoV5 } from "../src/durable/schema";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { extractHtmlTitle, fetchLinkTitle, isSafeExternalUrl } from "../src/services/link-preview";

const bindings = env as unknown as Env;

const login = async (): Promise<string> => {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passcode: bindings.APP_PASSCODE }),
    },
    bindings,
  );
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!;
};

const api = async (
  cookie: string,
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) => {
  return app.request(
    path,
    {
      method: options.method ?? "GET",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(options.body !== undefined && !(options.body instanceof FormData)
          ? { "content-type": "application/json" }
          : {}),
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined
        ? {
            body: options.body instanceof FormData ? options.body : JSON.stringify(options.body),
          }
        : {}),
    },
    bindings,
  );
};

// Check what was admitted to pi-durable, not just the public display text or HTTP status.
const readHandoffInput = async () => {
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
  return vi.waitFor(
    async () => {
      const input = await runInDurableObject(stub, async (hub, state) => {
        const root = await getChannelRoot(new DurableObjectSqliteDatabase(state.storage), "web");
        const conv = await hub["harness"].conversation(
          root!.conversation_id as ConversationId,
          BACKGROUND_CONTEXT,
        );
        const page = await conv!.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT);
        const entry = page.items.find(UserInputEntry.is);
        return entry && { model: JSON.stringify(entry.model), ids: entry.data.source_stream_ids };
      });
      if (!input?.model) throw new Error("Waiting for the user turn");
      return input;
    },
    { timeout: 3000 },
  );
};

beforeEach(async () => {
  await reset();
});

describe("Stream Chrono backend", () => {
  it("migrates legacy v4 image_r2_key and root_id replies into attachments and threads idempotently", async () => {
    const { USER_HUB } = bindings;
    await runInDurableObject(
      USER_HUB.get(USER_HUB.idFromName("mig-v5-test")),
      async (hub, state) => {
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);

        // Insert legacy rows simulating v4 state (happened_at = 0, image_r2_key set, root_id reply)
        await db.run(
          `INSERT INTO stream_entries
          (id, root_id, content, image_r2_key, happened_at, pinned, thread_id, deleted_at, created_at, updated_at)
         VALUES (?, NULL, ?, ?, 0, 0, NULL, NULL, ?, ?)`,
          "legacy_root",
          "第一行标题\n第二行正文",
          "media/owner/11111111-1111-4111-8111-111111111111.png",
          1000,
          1000,
        );
        await db.run(
          `INSERT INTO stream_entries
          (id, root_id, content, image_r2_key, happened_at, pinned, thread_id, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 0, 0, NULL, NULL, ?, ?)`,
          "legacy_reply",
          "legacy_root",
          "这是一条旧追记",
          2000,
          2000,
        );

        // Run v5 migration twice to confirm idempotency
        await migrateStreamChronoV5(db, 5000);
        await migrateStreamChronoV5(db, 6000);

        const rootRow = await db.get<{
          happened_at: number;
          thread_id: string | null;
        }>(`SELECT happened_at, thread_id FROM stream_entries WHERE id = 'legacy_root'`);
        const replyRow = await db.get<{
          happened_at: number;
          root_id: string | null;
          thread_id: string | null;
        }>(`SELECT happened_at, root_id, thread_id FROM stream_entries WHERE id = 'legacy_reply'`);

        expect(rootRow?.happened_at).toBe(1000);
        expect(replyRow?.happened_at).toBe(2000);
        expect(rootRow?.thread_id).toBeTruthy();
        expect(replyRow?.thread_id).toBe(rootRow?.thread_id);
        expect(replyRow?.root_id).toBeNull();

        const attachments = await db.all<{ kind: string; r2_key: string }>(
          `SELECT kind, r2_key FROM stream_attachments WHERE entry_id = 'legacy_root'`,
        );
        expect(attachments).toHaveLength(1);
        expect(attachments[0]).toEqual({
          kind: "image",
          r2_key: "media/owner/11111111-1111-4111-8111-111111111111.png",
        });

        const thread = await db.get<{ title: string }>(
          `SELECT title FROM stream_threads WHERE id = ?`,
          rootRow!.thread_id,
        );
        expect(thread?.title).toBe("第一行标题");
      },
    );
  });

  it("supports happened_at ordering, composite cursor pagination, idempotent client_event_id, inline tags, and bare URL extraction", async () => {
    const cookie = await login();
    const sameTime = "2026-11-10T08:00:00.000Z";
    const earlier = "2026-11-09T08:00:00.000Z";
    const later = "2026-11-11T08:00:00.000Z";

    const r1 = await api(cookie, "/api/stream", {
      method: "POST",
      body: {
        content: "阅读 https://example.com/post#anchor-only 很有启发 #阅读 #思考",
        happened_at: sameTime,
        client_event_id: "evt_idem_0001",
      },
    });
    expect(r1.status).toBe(201);
    const e1 = streamEntrySchema.parse(await r1.json());
    expect(e1.tags.sort()).toEqual(["思考", "阅读"]);
    expect(e1.tags).not.toContain("anchor-only");
    expect(e1.attachments.some((a) => a.kind === "link" && a.domain === "example.com")).toBe(true);

    // Duplicate client_event_id returns same entry without creating a duplicate
    const r1Dup = await api(cookie, "/api/stream", {
      method: "POST",
      body: {
        content: "重复提交的内容",
        happened_at: sameTime,
        client_event_id: "evt_idem_0001",
      },
    });
    expect(r1Dup.status).toBe(201);
    const e1Dup = streamEntrySchema.parse(await r1Dup.json());
    expect(e1Dup.id).toBe(e1.id);

    const r2 = await api(cookie, "/api/stream", {
      method: "POST",
      body: { content: "同时间另一条", happened_at: sameTime, pinned: true },
    });
    const e2 = streamEntrySchema.parse(await r2.json());

    const r3 = await api(cookie, "/api/stream", {
      method: "POST",
      body: { content: "更早一条", happened_at: earlier },
    });
    const e3 = streamEntrySchema.parse(await r3.json());

    const r4 = await api(cookie, "/api/stream", {
      method: "POST",
      body: { content: "最新一条", happened_at: later },
    });
    const e4 = streamEntrySchema.parse(await r4.json());

    // Paginate 2 at a time and verify zero duplicates and exact order
    const p1 = streamListResponseSchema.parse(
      await (await api(cookie, "/api/stream?limit=2")).json(),
    );
    expect(p1.items).toHaveLength(2);
    expect(p1.next_cursor).toBeTruthy();

    const p2 = streamListResponseSchema.parse(
      await (
        await api(cookie, `/api/stream?limit=2&cursor=${encodeURIComponent(p1.next_cursor!)}`)
      ).json(),
    );
    expect(p2.items).toHaveLength(2);
    expect(p2.next_cursor).toBeNull();

    const orderedIds = [...p1.items, ...p2.items].map((i) => i.id);
    expect(new Set(orderedIds).size).toBe(4);
    expect(orderedIds[0]).toBe(e4.id);
    expect(orderedIds[3]).toBe(e3.id);

    // Pinned filter accepts both true and false correctly
    const pinnedList = streamListResponseSchema.parse(
      await (await api(cookie, "/api/stream?pinned=true")).json(),
    );
    expect(pinnedList.items.map((i) => i.id)).toEqual([e2.id]);
    const unpinnedList = streamListResponseSchema.parse(
      await (await api(cookie, "/api/stream?pinned=false")).json(),
    );
    expect(unpinnedList.items.map((i) => i.id)).not.toContain(e2.id);

    // Kind filter for link
    const linkList = streamListResponseSchema.parse(
      await (await api(cookie, "/api/stream?kind=link")).json(),
    );
    expect(linkList.items.map((i) => i.id)).toEqual([e1.id]);
  });

  it("handles multimodal media upload, security headers, and rejects HTML/SVG/JS/video", async () => {
    const cookie = await login();

    // Valid PNG
    const pngForm = new FormData();
    pngForm.set(
      "file",
      new File([new Uint8Array([137, 80, 78, 71])], "pic.png", { type: "image/png" }),
    );
    const pngRes = await api(cookie, "/api/stream/media", { method: "POST", body: pngForm });
    expect(pngRes.status).toBe(201);
    const pngData = (await pngRes.json()) as { kind: string; r2_key: string; url: string };
    expect(pngData.kind).toBe("image");
    const pngGet = await api(cookie, pngData.url);
    expect(pngGet.status).toBe(200);
    expect(pngGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngGet.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(pngGet.headers.get("content-disposition")).toBeNull();

    // Valid Audio with codecs param + duration_ms
    const audioForm = new FormData();
    audioForm.set(
      "file",
      new File([new Uint8Array([1, 2, 3, 4])], "voice.webm", { type: "audio/webm;codecs=opus" }),
    );
    audioForm.set("duration_ms", "4500");
    const audioRes = await api(cookie, "/api/stream/media", { method: "POST", body: audioForm });
    expect(audioRes.status).toBe(201);
    const audioData = (await audioRes.json()) as { kind: string; url: string; duration_ms: number };
    expect(audioData.kind).toBe("audio");
    expect(audioData.duration_ms).toBe(4500);
    const audioGet = await api(cookie, audioData.url);
    expect(audioGet.status).toBe(200);
    expect(audioGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(audioGet.headers.get("cache-control")).toBe("private, max-age=3600");

    // Valid PDF -> forced download attachment
    const pdfForm = new FormData();
    pdfForm.set(
      "file",
      new File([new Uint8Array([37, 80, 68, 70])], "notes.pdf", { type: "application/pdf" }),
    );
    const pdfRes = await api(cookie, "/api/stream/media", { method: "POST", body: pdfForm });
    expect(pdfRes.status).toBe(201);
    const pdfData = (await pdfRes.json()) as { kind: string; r2_key: string; url: string };
    expect(pdfData.kind).toBe("file");
    const pdfGet = await api(cookie, pdfData.url);
    expect(pdfGet.status).toBe(200);
    expect(pdfGet.headers.get("content-disposition")).toBe("attachment");
    expect(pdfGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pdfGet.headers.get("cache-control")).toBe("private, no-store");

    // Reject dangerous / unsupported MIME types
    const rejected: Array<[string, string]> = [
      ["xss.html", "text/html"],
      ["vec.svg", "image/svg+xml"],
      ["evil.js", "application/javascript"],
      ["clip.mp4", "video/mp4"],
      ["bad.exe", "application/x-msdownload"],
    ];
    for (const [name, type] of rejected) {
      const form = new FormData();
      form.set("file", new File(["payload"], name, { type }));
      const res = await api(cookie, "/api/stream/media", { method: "POST", body: form });
      expect(res.status).toBe(400);
    }
  });

  it("supports Threads & Tags CRUD, FTS search across tags/files/threads, and safe unlink on delete", async () => {
    const cookie = await login();

    const thrRes = await api(cookie, "/api/stream/threads", {
      method: "POST",
      body: { title: "年度复盘线索" },
    });
    expect(thrRes.status).toBe(201);
    const thread = streamThreadSummarySchema.parse(await thrRes.json());

    const m1 = streamEntrySchema.parse(
      await (
        await api(cookie, "/api/stream", {
          method: "POST",
          body: {
            content: "第一步：整理目标",
            thread_id: thread.id,
            happened_at: "2026-12-01T10:00:00.000Z",
            tags: ["规划"],
            attachments: [
              {
                kind: "file",
                r2_key: "stream/owner/22222222-2222-4222-8222-222222222222.pdf",
                filename: "roadmap-2027.pdf",
                mime_type: "application/pdf",
                size_bytes: 2048,
              },
            ],
          },
        })
      ).json(),
    );

    const m2 = streamEntrySchema.parse(
      await (
        await api(cookie, "/api/stream", {
          method: "POST",
          body: {
            content: "第二步：复盘完成",
            thread_id: thread.id,
            happened_at: "2026-12-02T10:00:00.000Z",
          },
        })
      ).json(),
    );

    // Thread detail ordered happened_at ASC
    const detail = streamThreadDetailSchema.parse(
      await (await api(cookie, `/api/stream/threads/${thread.id}`)).json(),
    );
    expect(detail.items.map((i) => i.id)).toEqual([m1.id, m2.id]);
    expect(detail.thread.entry_count).toBe(2);

    // Rename thread and search by new thread title + filename + tag
    const renamed = streamThreadSummarySchema.parse(
      await (
        await api(cookie, `/api/stream/threads/${thread.id}`, {
          method: "PATCH",
          body: { title: "路线图专题" },
        })
      ).json(),
    );
    expect(renamed.title).toBe("路线图专题");

    const hitByThread = streamListResponseSchema.parse(
      await (await api(cookie, `/api/stream?q=${encodeURIComponent("路线图专题")}`)).json(),
    );
    expect(hitByThread.items.map((i) => i.id)).toContain(m1.id);

    const hitByFile = streamListResponseSchema.parse(
      await (await api(cookie, "/api/stream?q=roadmap-2027")).json(),
    );
    expect(hitByFile.items.map((i) => i.id)).toEqual([m1.id]);

    // Tags CRUD: rename & delete without deleting moments
    const tagsRes = (await (await api(cookie, "/api/stream/tags")).json()) as { items: unknown[] };
    const tag = streamTagSchema.parse(tagsRes.items[0]);
    expect(tag.name).toBe("规划");
    expect(tag.count).toBe(1);

    const updatedTag = streamTagSchema.parse(
      await (
        await api(cookie, `/api/stream/tags/${tag.id}`, {
          method: "PATCH",
          body: { name: "战略规划" },
        })
      ).json(),
    );
    expect(updatedTag.name).toBe("战略规划");

    const hitByTag = streamListResponseSchema.parse(
      await (await api(cookie, `/api/stream?q=${encodeURIComponent("战略规划")}`)).json(),
    );
    expect(hitByTag.items.map((i) => i.id)).toEqual([m1.id]);

    expect((await api(cookie, `/api/stream/tags/${tag.id}`, { method: "DELETE" })).status).toBe(
      200,
    );
    // Delete thread unlinks moments without deleting them
    expect(
      (await api(cookie, `/api/stream/threads/${thread.id}`, { method: "DELETE" })).status,
    ).toBe(200);

    const remaining = streamListResponseSchema.parse(
      await (await api(cookie, "/api/stream")).json(),
    );
    expect(remaining.items.map((i) => i.id).sort()).toEqual([m1.id, m2.id].sort());
    expect(remaining.items.every((i) => i.thread_id === null)).toBe(true);
    expect(remaining.items.find((i) => i.id === m1.id)?.tags).toEqual([]);
  });

  it("enforces write-only Capture Webhook authentication and rotation", async () => {
    const cookie = await login();

    // Disabled initially -> 401
    expect(
      (
        await api("", "/api/stream/capture", {
          method: "POST",
          body: { content: "should fail" },
        })
      ).status,
    ).toBe(401);

    // Rotate token -> returns plaintext ONCE
    const rotated = streamCaptureRotateResponseSchema.parse(
      await (await api(cookie, "/api/settings/stream-capture/rotate", { method: "POST" })).json(),
    );
    expect(rotated.token.startsWith("sg_cap_")).toBe(true);
    expect(rotated.settings.enabled).toBe(true);

    // Settings GET never returns plaintext token
    const settings = streamCaptureSettingsSchema.parse(
      await (await api(cookie, "/api/settings/stream-capture")).json(),
    );
    expect(settings.token_preview).not.toBe(rotated.token);
    expect(settings.enabled).toBe(true);

    // Wrong token -> 401
    expect(
      (
        await api("", "/api/stream/capture", {
          method: "POST",
          body: { content: "bad token" },
          headers: { authorization: "Bearer sg_cap_wrong" },
        })
      ).status,
    ).toBe(401);

    // Valid token -> 201 write succeeds
    const cap1 = await api("", "/api/stream/capture", {
      method: "POST",
      body: {
        content: "来自外部捷径的记录 #快捷指令",
        url: "https://example.com/news",
        thread_title: "外部收集",
        client_event_id: "evt_cap_0001",
      },
      headers: { authorization: `Bearer ${rotated.token}` },
    });
    expect(cap1.status).toBe(201);
    const body1 = (await cap1.json()) as { id: string; created: boolean };
    expect(body1.created).toBe(true);

    // Idempotent duplicate capture
    const capDup = await api("", "/api/stream/capture", {
      method: "POST",
      body: { content: "duplicate", client_event_id: "evt_cap_0001" },
      headers: { authorization: `Bearer ${rotated.token}` },
    });
    expect(capDup.status).toBe(201);
    expect((await capDup.json()) as { id: string; created: boolean }).toEqual({
      id: body1.id,
      created: false,
    });

    // Strictly write-only: GET /api/stream with capture token MUST return 401
    expect(
      (
        await api("", "/api/stream", {
          method: "GET",
          headers: { authorization: `Bearer ${rotated.token}` },
        })
      ).status,
    ).toBe(401);

    // Disable token -> subsequent capture returns 401
    const disabled = streamCaptureSettingsSchema.parse(
      await (await api(cookie, "/api/settings/stream-capture", { method: "DELETE" })).json(),
    );
    expect(disabled.enabled).toBe(false);
    expect(
      (
        await api("", "/api/stream/capture", {
          method: "POST",
          body: { content: "after disable" },
          headers: { authorization: `Bearer ${rotated.token}` },
        })
      ).status,
    ).toBe(401);
  });

  it("supports multipart/form-data on write-only Capture Webhook with security checks and idempotency", async () => {
    const cookie = await login();
    const rotated = streamCaptureRotateResponseSchema.parse(
      await (await api(cookie, "/api/settings/stream-capture/rotate", { method: "POST" })).json(),
    );

    // 401 without valid token
    const unauthForm = new FormData();
    unauthForm.set("content", "should fail");
    expect(
      (await api("", "/api/stream/capture", { method: "POST", body: unauthForm })).status,
    ).toBe(401);

    // Reject HTML and SVG uploads with 400
    for (const [name, type] of [
      ["bad.html", "text/html"],
      ["bad.svg", "image/svg+xml"],
    ] as const) {
      const badForm = new FormData();
      badForm.set("file", new File(["<script>alert(1)</script>"], name, { type }));
      const res = await api("", "/api/stream/capture", {
        method: "POST",
        body: badForm,
        headers: { authorization: `Bearer ${rotated.token}` },
      });
      expect(res.status).toBe(400);
    }

    // Single PNG + content + tags (JSON array) + thread_title + pinned + client_event_id
    const form = new FormData();
    form.set("content", "随手拍一张白板");
    form.set("tags", JSON.stringify(["白板", "灵感"]));
    form.set("thread_title", "会议速记");
    form.set("pinned", "true");
    form.set("client_event_id", "evt_mp_cap_0001");
    form.set(
      "file",
      new File([new Uint8Array([137, 80, 78, 71])], "board.png", { type: "image/png" }),
    );

    const res1 = await api("", "/api/stream/capture", {
      method: "POST",
      body: form,
      headers: { authorization: `Bearer ${rotated.token}` },
    });
    expect(res1.status).toBe(201);
    const created1 = streamEntrySchema.parse(await res1.json());
    expect(created1.content).toBe("随手拍一张白板");
    expect(created1.pinned).toBe(true);
    expect(created1.thread_title).toBe("会议速记");
    expect(created1.tags.sort()).toEqual(["白板", "灵感"].sort());
    expect(created1.attachments).toHaveLength(1);
    expect(created1.attachments[0]?.kind).toBe("image");
    expect(created1.attachments[0]?.filename).toBe("board.png");

    // Idempotent duplicate client_event_id returns same entry without creating a duplicate
    const dupForm = new FormData();
    dupForm.set("content", "重复推送");
    dupForm.set("client_event_id", "evt_mp_cap_0001");
    dupForm.set(
      "file",
      new File([new Uint8Array([137, 80, 78, 71])], "dup.png", { type: "image/png" }),
    );
    const resDup = await api("", "/api/stream/capture", {
      method: "POST",
      body: dupForm,
      headers: { authorization: `Bearer ${rotated.token}` },
    });
    expect(resDup.status).toBe(201);
    const dupEntry = streamEntrySchema.parse(await resDup.json());
    expect(dupEntry.id).toBe(created1.id);

    // Multi-file upload (PDF + audio with duration_ms) + repeated/comma tags + url
    const multiForm = new FormData();
    multiForm.append("tags", "资料,语音");
    multiForm.append("tags", "复盘");
    multiForm.set("url", "https://example.com/ref");
    multiForm.set("duration_ms", "3200");
    multiForm.append(
      "files",
      new File([new Uint8Array([37, 80, 68, 70])], "doc.pdf", { type: "application/pdf" }),
    );
    multiForm.append(
      "files",
      new File([new Uint8Array([1, 2, 3])], "memo.webm", { type: "audio/webm;codecs=opus" }),
    );

    const multiRes = await api("", "/api/stream/capture", {
      method: "POST",
      body: multiForm,
      headers: { authorization: `Bearer ${rotated.token}` },
    });
    expect(multiRes.status).toBe(201);
    const multiEntry = streamEntrySchema.parse(await multiRes.json());
    expect(multiEntry.tags.sort()).toEqual(["复盘", "语音", "资料"].sort());
    expect(multiEntry.attachments.map((a) => a.kind).sort()).toEqual(["audio", "file", "link"]);
    expect(multiEntry.attachments.find((a) => a.kind === "audio")?.duration_ms).toBe(3200);
  });

  it("blocks SSRF targets and extracts HTML titles safely", async () => {
    const blocked = [
      "http://localhost/admin",
      "http://127.0.0.1:8787/",
      "http://10.0.0.1/internal",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.0.5/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://printer.local/",
      "http://svc.internal/",
      "file:///etc/passwd",
      "https://user:pass@example.com/",
    ];
    for (const url of blocked) {
      expect(isSafeExternalUrl(url), `expected blocked: ${url}`).toBeNull();
    }
    expect(isSafeExternalUrl("https://example.com/article")?.hostname).toBe("example.com");

    expect(
      extractHtmlTitle(
        `<html><head><meta property="og:title" content="Hello &amp; World" /><title>Fallback</title></head></html>`,
      ),
    ).toBe("Hello & World");
    expect(extractHtmlTitle(`<html><head><title>Plain &lt;Title&gt;</title></head></html>`)).toBe(
      "Plain <Title>",
    );

    // Redirect to metadata IP must be blocked
    const res = await fetchLinkTitle("https://example.com/start", async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    });
    expect(res.title).toBeNull();
  });

  it.each([
    { scope: "one", selected: ["B"], wholeThread: false, expected: ["B"] },
    { scope: "multiple", selected: ["C", "A", "A"], wholeThread: false, expected: ["A", "C"] },
    { scope: "thread", selected: [], wholeThread: true, expected: ["A", "B", "C"] },
    { scope: "overlap", selected: ["B", "Y"], wholeThread: true, expected: ["A", "B", "Y", "C"] },
  ])(
    "only attaches explicitly selected Moments to the model input: $scope",
    async ({ selected, wholeThread, expected }) => {
      const cookie = await login();
      const stub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
      await runInDurableObject(stub, async (hub, state) => {
        await hub.bootstrap();
        const db = new DurableObjectSqliteDatabase(state.storage);
        await db.run(`INSERT INTO stream_threads(id, title, created_at, updated_at)
        VALUES ('repair', '修车线索', 1, 1), ('private', '其他线索', 1, 1)`);
        await db.run(`INSERT INTO stream_entries(id, thread_id, content, happened_at, created_at, updated_at, deleted_at) VALUES
        ('A', 'repair', 'moment-A', 1000, 5, 5, NULL),
        ('B', 'repair', 'moment-B', 2000, 2, 2, NULL),
        ('C', 'repair', 'moment-C', 4000, 3, 3, NULL),
        ('X', 'private', 'moment-X', 3000, 4, 4, NULL),
        ('Y', NULL, 'moment-Y', 2000, 1, 1, NULL),
        ('D', 'repair', 'moment-D', 3000, 6, 6, 7)`);
      });
      const res = await api(cookie, "/api/chat/send", {
        method: "POST",
        body: { handoff_stream_ids: selected, handoff_thread_ids: wholeThread ? ["repair"] : [] },
      });
      expect(res.status).toBe(202);

      const input = await readHandoffInput();
      expect(input.model.match(/moment-[A-Z]/g)).toEqual(expected.map((id) => `moment-${id}`));
      expect(input.ids).toEqual(expected);
      expect(input.model).not.toContain("其他线索");
      expect(input.model.includes("修车线索")).toBe(wholeThread);
    },
  );

  it("rejects a missing Moment or empty Thread rather than sending a partial reference", async () => {
    const cookie = await login();
    const thread = streamThreadSummarySchema.parse(
      await (
        await api(cookie, "/api/stream/threads", {
          method: "POST",
          body: { title: "空线索" },
        })
      ).json(),
    );
    const moment = streamEntrySchema.parse(
      await (
        await api(cookie, "/api/stream", {
          method: "POST",
          body: { content: "只留在草稿里" },
        })
      ).json(),
    );
    for (const scope of [
      { handoff_stream_ids: [moment.id, "missing"] },
      { handoff_thread_ids: [thread.id] },
    ]) {
      const response = await api(cookie, "/api/chat/send", {
        method: "POST",
        body: { text: "测试", ...scope },
      });
      expect(response.status).toBe(400);
    }
    const history = await (
      await api(cookie, "/api/chat/history")
    ).json<{ user_messages: unknown[] }>();
    expect(history.user_messages).toEqual([]);
  });

  it("acknowledges a retry after deletion but rejects a new send of the deleted Moment", async () => {
    const cookie = await login();
    const moment = streamEntrySchema.parse(
      await (
        await api(cookie, "/api/stream", { method: "POST", body: { content: "原记录" } })
      ).json(),
    );
    const send = (client_event_id: string) =>
      api(cookie, "/api/chat/send", {
        method: "POST",
        body: { handoff_stream_ids: [moment.id], client_event_id },
      });
    const accepted = await send("chat-retry-01");
    expect(accepted.status).toBe(202);
    expect((await api(cookie, `/api/stream/${moment.id}`, { method: "DELETE" })).status).toBe(200);
    const retry = await send("chat-retry-01");
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual(await accepted.json());
    expect((await send("chat-retry-02")).status).toBe(400);
  });

  it("includes ordered thread content, tags and attachment summaries in the model input", async () => {
    const cookie = await login();
    const thr = streamThreadSummarySchema.parse(
      await (
        await api(cookie, "/api/stream/threads", {
          method: "POST",
          body: { title: "设计线索" },
        })
      ).json(),
    );
    await api(cookie, "/api/stream", {
      method: "POST",
      body: { content: "想法 A #设计", thread_id: thr.id, happened_at: "2026-12-05T09:00:00.000Z" },
    });
    await api(cookie, "/api/stream", {
      method: "POST",
      body: {
        content: "想法 B",
        thread_id: thr.id,
        happened_at: "2026-12-05T10:00:00.000Z",
        attachments: [{ kind: "link", url: "https://example.com/spec", title: "Spec Doc" }],
      },
    });

    const chatRes = await api(cookie, "/api/chat/send", {
      method: "POST",
      body: { handoff_thread_ids: [thr.id] },
    });
    expect(chatRes.status).toBe(202);
    const { model } = await readHandoffInput();
    expect(model).toContain("设计线索");
    expect(model).toContain("想法 A #设计");
    expect(model).toContain("标签：#设计");
    expect(model).toContain("想法 B");
    expect(model.indexOf("想法 A")).toBeLessThan(model.indexOf("想法 B"));
    expect(model).toContain("Spec Doc");
    expect(model).toContain("https://example.com/spec");
  });
});
