import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createArtifactShare,
  deleteArtifact,
  deleteArtifactShare,
  getArtifactRevision,
  getArtifactShareState,
  publishArtifactRecord,
  resolvePublicArtifactShare,
  updateArtifactShare,
} from "../src/durable/repos/artifacts";
import { initializeSchema } from "../src/durable/schema";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "../src/durable/sqlite";
import type { Env } from "../src/env";
import { errorResponse } from "../src/lib/errors";
import { sha256Hex } from "../src/lib/secrets";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const TEST_SECRET = "test-session-secret-0123456789abcdef";

const hubMock = {
  currentSessionVersion: vi.fn(async () => 1),
  getArtifactShare: vi.fn(),
  createArtifactShare: vi.fn(),
  updateArtifactShare: vi.fn(),
  deleteArtifactShare: vi.fn(),
  resolvePublicArtifactShare: vi.fn(),
  getArtifactVersion: vi.fn(),
};

vi.mock("../src/durable/user-hub", () => ({
  getHub: () => hubMock,
}));

import { requireOwnerCookieSameOrigin } from "../src/http/middleware";
import { artifactRoutes } from "../src/http/routes/artifacts";
import { mediaRoutes } from "../src/http/routes/media";
import { shareRoutes } from "../src/http/routes/share";
import type { AppEnv } from "../src/http/types";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function createSqliteDb(): SqliteDatabase {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON;");
  let inTx = false;
  const execAdapter: SqliteExecutor = {
    async exec(sql: string) {
      raw.exec(sql);
    },
    async get<T>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
      return raw.prepare(sql).get(...params) as T | undefined;
    },
    async all<T>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
      return raw.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, ...params: SqliteValue[]) {
      raw.prepare(sql).run(...params);
    },
    async runCounted(sql: string, ...params: SqliteValue[]) {
      return Number(raw.prepare(sql).run(...params).changes);
    },
  };
  return {
    ...execAdapter,
    async close() {
      raw.close();
    },
    async transaction<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
      if (inTx) return fn(execAdapter);
      inTx = true;
      raw.exec("BEGIN IMMEDIATE;");
      try {
        const result = await fn(execAdapter);
        raw.exec("COMMIT;");
        return result;
      } catch (err) {
        raw.exec("ROLLBACK;");
        throw err;
      } finally {
        inTx = false;
      }
    },
  };
}

function createFakeEnv(
  objects: Record<string, { bytes: Uint8Array; contentType: string }> = {},
): Env {
  const bucket = {
    head: vi.fn(async (key: string) => (objects[key] ? { key } : null)),
    get: vi.fn(async (key: string) => {
      const entry = objects[key];
      if (!entry) return null;
      const copy = new Uint8Array(entry.bytes);
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
        arrayBuffer: async () => copy.buffer,
        httpMetadata: { contentType: entry.contentType },
        httpEtag: `"etag-${key}"`,
      };
    }),
  };
  return {
    SESSION_SECRET: TEST_SECRET,
    MEDIA: bucket as unknown as R2Bucket,
  } as Env;
}

describe("RFC-0008 public artifact shares", () => {
  let db: SqliteDatabase;

  beforeEach(async () => {
    vi.clearAllMocks();
    hubMock.currentSessionVersion.mockResolvedValue(1);
    db = createSqliteDb();
    await initializeSchema(db);
  });

  it("blocks stale POST resurrection after revoke, rotates binding_id on update, and revokes on delete", async () => {
    const v1 = await publishArtifactRecord(
      db,
      {
        title: "初稿",
        type: "web",
        contentText: "<h1>v1</h1>",
        sizeBytes: 11,
        summary: "内部摘要",
        taskId: "task_secret",
        runId: "run_secret",
        sourceMachineId: "mach_secret",
        sourceMachinePath: "/secret/index.html",
      },
      100,
    );
    const id = v1.artifact.id;
    await publishArtifactRecord(
      db,
      {
        artifactId: id,
        baseVersion: 1,
        expectedCurrentVersion: 1,
        title: "二稿",
        type: "web",
        contentText: "<h1>v2</h1>",
        sizeBytes: 11,
      },
      200,
    );

    expect(await getArtifactShareState(db, id)).toEqual({ share_epoch: 0, share: null });

    const created = await createArtifactShare(
      db,
      { artifactId: id, version: 1, expectedShareEpoch: 0, tokenHash: "hash_one" },
      300,
    );
    expect(created.share_epoch).toBe(1);
    expect(created.share?.version).toBe(1);

    // Duplicate create with stale epoch fails.
    await expect(
      createArtifactShare(
        db,
        { artifactId: id, version: 1, expectedShareEpoch: 0, tokenHash: "hash_dup" },
        301,
      ),
    ).rejects.toMatchObject({ status: 409, code: "SHARE_CONFLICT" });

    // Revoke with mismatched binding fails.
    await expect(
      deleteArtifactShare(db, { artifactId: id, bindingId: "wrong_bind" }, 302),
    ).rejects.toMatchObject({ status: 409, code: "SHARE_CONFLICT" });

    const revoked = await deleteArtifactShare(
      db,
      { artifactId: id, bindingId: created.share!.binding_id },
      303,
    );
    expect(revoked).toEqual({ share_epoch: 2, share: null });

    // Delayed POST arriving after revoke with old epoch MUST fail (no resurrection).
    await expect(
      createArtifactShare(
        db,
        { artifactId: id, version: 1, expectedShareEpoch: 0, tokenHash: "hash_stale" },
        304,
      ),
    ).rejects.toMatchObject({ status: 409, code: "SHARE_CONFLICT" });
    expect(await resolvePublicArtifactShare(db, "hash_one")).toBeNull();
    expect(await resolvePublicArtifactShare(db, "hash_stale")).toBeNull();

    // Fresh re-share succeeds with incremented epoch and strict allowlist projection.
    const recreated = await createArtifactShare(
      db,
      { artifactId: id, version: 1, expectedShareEpoch: 2, tokenHash: "hash_two" },
      305,
    );
    expect(recreated.share_epoch).toBe(3);
    const projected = await resolvePublicArtifactShare(db, "hash_two");
    expect(Object.keys(projected!).sort()).toEqual([
      "binding_id",
      "content_text",
      "is_safe_image",
      "language",
      "mime_type",
      "r2_key",
      "size_bytes",
      "title",
      "type",
      "version",
    ]);
    expect(projected).toMatchObject({ title: "初稿", version: 1, content_text: "<h1>v1</h1>" });

    // Updating rotates binding_id while keeping token_hash.
    const updated = await updateArtifactShare(
      db,
      { artifactId: id, version: 2, bindingId: recreated.share!.binding_id },
      306,
    );
    expect(updated.share_epoch).toBe(4);
    expect(updated.share!.version).toBe(2);
    expect(updated.share!.binding_id).not.toBe(recreated.share!.binding_id);

    // Old binding cannot update or delete.
    await expect(
      updateArtifactShare(
        db,
        { artifactId: id, version: 1, bindingId: recreated.share!.binding_id },
        307,
      ),
    ).rejects.toMatchObject({ status: 409, code: "SHARE_CONFLICT" });

    const projectedV2 = await resolvePublicArtifactShare(db, "hash_two");
    expect(projectedV2).toMatchObject({
      title: "二稿",
      version: 2,
      binding_id: updated.share!.binding_id,
    });

    // Soft-deleting artifact revokes share immediately in same transaction.
    expect(await deleteArtifact(db, id, 400)).toBe(true);
    expect(await resolvePublicArtifactShare(db, "hash_two")).toBeNull();
    expect(await getArtifactShareState(db, id)).toBeNull();
  });

  it("enforces owner Cookie + same-origin CSRF checks and blocks /api/media/artifacts/*", async () => {
    const app = new Hono<AppEnv>();
    app.onError((err) => errorResponse(err));
    app.post("/protected", requireOwnerCookieSameOrigin, (c) => c.json({ ok: true }));
    app.get("/protected", requireOwnerCookieSameOrigin, (c) => c.json({ ok: true }));
    app.route("/", mediaRoutes);

    const token = await issueSessionToken(TEST_SECRET, 1);
    const env = createFakeEnv({
      "avatars/owner/123e4567-e89b-42d3-a456-426614174000.png": {
        bytes: PNG_BYTES,
        contentType: "image/png",
      },
      "artifacts/art_1/v1": {
        bytes: new TextEncoder().encode("secret"),
        contentType: "text/plain",
      },
    });

    // Bearer-only rejected on POST and GET.
    expect(
      (
        await app.request(
          "https://app.example/protected",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              Origin: "https://app.example",
            },
          },
          env,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await app.request(
          "https://app.example/protected",
          { headers: { Authorization: `Bearer ${token}` } },
          env,
        )
      ).status,
    ).toBe(401);

    // Missing Origin on POST rejected.
    expect(
      (
        await app.request(
          "https://app.example/protected",
          {
            method: "POST",
            headers: { Cookie: `${SESSION_COOKIE}=${token}` },
          },
          env,
        )
      ).status,
    ).toBe(403);

    // Cross-site Origin and Fetch Metadata rejected.
    expect(
      (
        await app.request(
          "https://app.example/protected",
          {
            method: "POST",
            headers: {
              Cookie: `${SESSION_COOKIE}=${token}`,
              Origin: "https://evil.example",
            },
          },
          env,
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await app.request(
          "https://app.example/protected",
          {
            method: "POST",
            headers: {
              Cookie: `${SESSION_COOKIE}=${token}`,
              Origin: "https://app.example",
              "Sec-Fetch-Site": "same-site",
            },
          },
          env,
        )
      ).status,
    ).toBe(403);

    // Valid Cookie + matching Origin allowed; loopback dev proxy allowed.
    expect(
      (
        await app.request(
          "https://app.example/protected",
          {
            method: "POST",
            headers: {
              Cookie: `${SESSION_COOKIE}=${token}`,
              Origin: "https://app.example",
              "Sec-Fetch-Site": "same-origin",
            },
          },
          env,
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request(
          "http://127.0.0.1:8787/protected",
          {
            method: "POST",
            headers: {
              Cookie: `${SESSION_COOKIE}=${token}`,
              Origin: "http://localhost:5173",
              "Sec-Fetch-Site": "same-origin",
            },
          },
          env,
        )
      ).status,
    ).toBe(200);

    // /api/media/artifacts/* blocked completely.
    expect(
      (await app.request("https://app.example/api/media/artifacts/art_1/v1", undefined, env))
        .status,
    ).toBe(400);
    expect(
      (await app.request("https://app.example/api/media/artifacts/art_1/blob_1", undefined, env))
        .status,
    ).toBe(400);

    // Avatars served safely with nosniff and private cache.
    const avatarRes = await app.request(
      "https://app.example/api/media/avatars/owner/123e4567-e89b-42d3-a456-426614174000.png",
      undefined,
      env,
    );
    expect(avatarRes.status).toBe(200);
    expect(avatarRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(avatarRes.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(avatarRes.headers.get("content-disposition")).toBeNull();
  });

  it("handles share management routes and anonymous /share/* responses safely", async () => {
    const app = new Hono<AppEnv>();
    app.onError((err) => errorResponse(err));
    app.route("/", shareRoutes);
    app.route("/", artifactRoutes);

    const env = createFakeEnv({
      "artifacts/art_1/img": { bytes: PNG_BYTES, contentType: "image/png" },
      "artifacts/art_1/forged": {
        bytes: new TextEncoder().encode("<svg onload=alert(1)></svg>"),
        contentType: "image/png",
      },
    });
    const sessionToken = await issueSessionToken(TEST_SECRET, 1);

    // POST /api/artifacts/:id/share stores only SHA-256 hash.
    hubMock.createArtifactShare.mockImplementationOnce(
      async ({ version, expectedShareEpoch, tokenHash }) => {
        expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
        return {
          share_epoch: expectedShareEpoch + 1,
          share: { version, binding_id: "sbind_1", updated_at: "2026-12-27T00:00:00.000Z" },
        };
      },
    );
    const postRes = await app.request(
      "https://app.example/api/artifacts/art_1/share",
      {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE}=${sessionToken}`,
          Origin: "https://app.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, expected_share_epoch: 0 }),
      },
      env,
    );
    expect(postRes.status).toBe(201);
    const postJson = (await postRes.json()) as { share_path: string };
    const rawShareToken = postJson.share_path.replace("/share/", "");
    expect(hubMock.createArtifactShare.mock.calls[0]![0].tokenHash).toBe(
      await sha256Hex(rawShareToken),
    );

    // DELETE requires If-Match.
    expect(
      (
        await app.request(
          "https://app.example/api/artifacts/art_1/share",
          {
            method: "DELETE",
            headers: {
              Cookie: `${SESSION_COOKIE}=${sessionToken}`,
              Origin: "https://app.example",
            },
          },
          env,
        )
      ).status,
    ).toBe(400);

    hubMock.deleteArtifactShare.mockResolvedValueOnce({ share_epoch: 2, share: null });
    expect(
      (
        await app.request(
          "https://app.example/api/artifacts/art_1/share",
          {
            method: "DELETE",
            headers: {
              Cookie: `${SESSION_COOKIE}=${sessionToken}`,
              Origin: "https://app.example",
              "If-Match": '"sbind_1"',
            },
          },
          env,
        )
      ).status,
    ).toBe(200);
    expect(hubMock.deleteArtifactShare).toHaveBeenCalledWith({
      artifactId: "art_1",
      bindingId: "sbind_1",
    });

    // Strict version parsing on private version download.
    for (const bad of ["1.5", "01", "1abc", "0", "-1"]) {
      expect(
        (
          await app.request(
            `https://app.example/api/artifacts/art_1/versions/${bad}`,
            undefined,
            env,
          )
        ).status,
      ).toBe(400);
    }

    // Download uses revision title/mime and forces octet-stream for web HTML.
    const artRow = await publishArtifactRecord(
      db,
      { title: "旧标题", type: "web", contentText: "<h1>hi</h1>", sizeBytes: 11 },
      10,
    );
    await publishArtifactRecord(
      db,
      {
        artifactId: artRow.artifact.id,
        baseVersion: 1,
        expectedCurrentVersion: 1,
        title: "新标题",
        type: "document",
        contentText: "# new",
        sizeBytes: 5,
      },
      20,
    );
    hubMock.getArtifactVersion.mockResolvedValueOnce(
      await getArtifactRevision(db, artRow.artifact.id, 1),
    );
    const dlRes = await app.request(
      `https://app.example/api/artifacts/${artRow.artifact.id}/versions/1/download`,
      undefined,
      env,
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(dlRes.headers.get("content-disposition")).toContain("attachment");
    expect(decodeURIComponent(dlRes.headers.get("content-disposition")!)).toContain("旧标题-v1");
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dlRes.headers.get("cache-control")).toBe("private, no-store");

    // Anonymous /share/:token for web escapes </script> and exposes zero internal fields.
    const webToken = "a".repeat(43);
    hubMock.resolvePublicArtifactShare.mockResolvedValue({
      title: "网页<Demo>",
      version: 2,
      type: "web",
      mime_type: "text/html",
      size_bytes: 40,
      language: "html",
      content_text: "<script>alert(1)</script><div>ok</div>",
      r2_key: null,
      binding_id: "sbind_live",
      is_safe_image: false,
    });
    const shareRes = await app.request(`https://app.example/share/${webToken}`, undefined, env);
    expect(shareRes.status).toBe(200);
    expect(shareRes.headers.get("cache-control")).toBe("private, no-store");
    expect(shareRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(shareRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(shareRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(shareRes.headers.get("content-security-policy")).toContain("connect-src 'none'");
    const html = await shareRes.text();
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('src="/artifact-preview.html#');
    expect(html).toContain("\\u003c/script\\u003e");
    expect(html).not.toContain("art_1");
    expect(html).not.toContain("task_");
    expect(html).not.toContain("r2_key");

    // Query overrides and stale binding_id return plain 404 without echoing path or token.
    const overrideRes = await app.request(
      `https://app.example/share/${webToken}?v=1`,
      undefined,
      env,
    );
    expect(overrideRes.status).toBe(404);
    expect(overrideRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await overrideRes.text()).not.toContain(webToken);

    const staleDlRes = await app.request(
      `https://app.example/share/${webToken}/download/sbind_old`,
      undefined,
      env,
    );
    expect(staleDlRes.status).toBe(404);

    // Forged PNG inline download is downgraded to attachment + octet-stream.
    hubMock.resolvePublicArtifactShare.mockResolvedValue({
      title: "伪造图片",
      version: 1,
      type: "file",
      mime_type: "image/png",
      size_bytes: 27,
      language: null,
      content_text: null,
      r2_key: "artifacts/art_1/forged",
      binding_id: "sbind_img",
      is_safe_image: true,
    });
    const forgedInline = await app.request(
      `https://app.example/share/${webToken}/download/sbind_img?inline=1`,
      undefined,
      env,
    );
    expect(forgedInline.status).toBe(200);
    expect(forgedInline.headers.get("content-type")).toBe("application/octet-stream");
    expect(forgedInline.headers.get("content-disposition")).toContain("attachment");

    // Real PNG inline download is served inline with image/png.
    hubMock.resolvePublicArtifactShare.mockResolvedValue({
      title: "真图片",
      version: 1,
      type: "file",
      mime_type: "image/png",
      size_bytes: PNG_BYTES.byteLength,
      language: null,
      content_text: null,
      r2_key: "artifacts/art_1/img",
      binding_id: "sbind_real",
      is_safe_image: true,
    });
    const realInline = await app.request(
      `https://app.example/share/${webToken}/download/sbind_real?inline=1`,
      undefined,
      env,
    );
    expect(realInline.status).toBe(200);
    expect(realInline.headers.get("content-type")).toBe("image/png");
    expect(realInline.headers.get("content-disposition")).toBe("inline");
  });

  it("ships a strict double-sandbox preview shell", () => {
    const shell = readFileSync(
      fileURLToPath(new URL("../../web/public/artifact-preview.html", import.meta.url)),
      "utf8",
    );
    expect(shell).toContain("new URL(window.location.href).origin");
    expect(shell).toContain("event.source !== window.parent");
    expect(shell).toContain('data.type !== "shiguang:artifact-preview"');
    expect(shell).toContain("shiguang:artifact-preview-ready");
    expect(shell).toContain('sandbox", "allow-scripts"');
    expect(shell).toContain('referrerpolicy", "no-referrer"');
    expect(shell).toContain("default-src 'none'");
    expect(shell).toContain("connect-src 'none'");
    expect(shell).toContain("base-uri 'none'");
    expect(shell).toContain("form-action 'none'");
    expect(shell).toContain("loaded = true");
    expect(shell).toContain('removeEventListener("message", onMessage)');
  });
});
