import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createExecutionContext, env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  artifactDetailSchema,
  artifactShareStateSchema,
  createArtifactShareResponseSchema,
} from "@shiguang/shared";
import {
  ARTIFACT_RETENTION_MS,
  restoreArtifactWithLifecycle,
  runArtifactMediaGc,
} from "../src/durable/artifact-gc";
import {
  FROZEN_MIGRATION_CHECKSUMS,
  SHIGUANG_MIGRATIONS,
  assertPublishedMigrationsImmutable,
} from "../src/durable/migrations";
import type { Env } from "../src/env";
import worker from "../src/index";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;
const enabled: Env = { ...bindings, PUBLIC_SHARE_ENABLED: "true" };
const origin = "https://localhost";

const request = (path: string, init: RequestInit = {}, target = enabled) =>
  worker.fetch(new Request(origin + path, init), target, createExecutionContext());

const makeOwner = async () => {
  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  const cookie = `${SESSION_COOKIE}=${token}`;
  const api = (path: string, method = "GET", body?: unknown, extraHeaders: HeadersInit = {}) =>
    request(path, {
      method,
      headers: {
        cookie,
        origin,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { api, cookie };
};

const expectPrivateHeaders = (res: Response) => {
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
};

beforeEach(async () => {
  await reset();
});

describe("Artifact share revocation, 30-day restore, and safe GC (#30)", () => {
  it("keeps v1/v2 frozen, enforces single winner on concurrent share creation, rejects stale epoch after revoke, and isolates web preview", async () => {
    await assertPublishedMigrationsImmutable();
    expect(FROZEN_MIGRATION_CHECKSUMS[1]).toBe(
      "84b1453a9db927e2ff269a09a70f4850df61394f6fe6f0b82c1e0a5c710df64f",
    );
    expect(FROZEN_MIGRATION_CHECKSUMS[2]).toBe(
      "fc90f89bda04301411dcb79147ddfae81f38ed5e270c5c7bd1c1677f6d4430fc",
    );
    expect(SHIGUANG_MIGRATIONS.length).toBeGreaterThanOrEqual(3);

    const { api } = await makeOwner();
    const pub = await api("/api/artifacts", "POST", {
      title: "交互图表",
      type: "web",
      content_text: `<!doctype html><html><body><div id="app">ok</div><script>alert("x")</script></body></html>`,
      summary: "internal-secret-summary",
    });
    expect(pub.status).toBe(201);
    const { artifact } = (await pub.json()) as { artifact: { id: string } };
    const sharePath = `/api/artifacts/${artifact.id}/share`;

    // Concurrent first-share requests with same expected_share_epoch -> exactly one succeeds.
    const [r1, r2] = await Promise.all([
      api(sharePath, "POST", { version: 1, expected_share_epoch: 0 }),
      api(sharePath, "POST", { version: 1, expected_share_epoch: 0 }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);
    const winnerRes = r1.status === 201 ? r1 : r2;
    const created = createArtifactShareResponseSchema.parse(await winnerRes.json());
    const shareToken = created.url.split("/").at(-1)!;

    // Anonymous web share renders via /artifact-preview.html double-sandboxed iframe without leaking private fields.
    const page = await request(created.url);
    expect(page.status).toBe(200);
    expectPrivateHeaders(page);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-src 'self'");
    expect(csp).not.toContain("unsafe-inline' '");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);
    const html = await page.text();
    expect(html).toContain('src="/artifact-preview.html"');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).not.toContain("internal-secret-summary");
    expect(html).not.toContain(artifact.id);
    expect(html).not.toContain("/api/");

    // Revoke share -> delayed stale POST with expected_share_epoch: 0 must conflict (409).
    const rev = await api(sharePath, "DELETE", undefined, {
      "if-match": `"${created.share.binding_id}"`,
    });
    expect(rev.status).toBe(200);
    expectPrivateHeaders(rev);
    const staleCreate = await api(sharePath, "POST", { version: 1, expected_share_epoch: 0 });
    expect(staleCreate.status).toBe(409);
    const afterRevokeGet = await request(created.url);
    expect(afterRevokeGet.status).toBe(404);
    expectPrivateHeaders(afterRevokeGet);
    expect(await afterRevokeGet.text()).toBe("");

    // Audit records exist and never store the raw share token.
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    await runInDurableObject(hub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec(`SELECT action, detail_json, binding_id FROM artifact_audit ORDER BY occurred_at ASC`)
        .toArray();
      expect(rows.map((r) => r.action)).toEqual(["share_created", "share_revoked"]);
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain(shareToken);
    });
  });

  it("synchronously revokes share on delete, restores private artifact without restoring public share, and GCs expired R2 objects with retry", async () => {
    const { api } = await makeOwner();
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));

    // Seed a binary file artifact with an R2 object.
    const artifactId = "art_gc_001";
    const r2Key = `artifacts/${artifactId}/blob_001`;
    await bindings.MEDIA.put(r2Key, new Uint8Array([1, 2, 3, 4]), {
      httpMetadata: { contentType: "application/octet-stream" },
    });
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO artifacts (id, title, type, mime_type, current_version, size_bytes, share_epoch, created_at, updated_at)
         VALUES (?, '压缩包', 'file', 'application/octet-stream', 1, 4, 0, ?, ?)`,
        artifactId,
        now,
        now,
      );
      state.storage.sql.exec(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, r2_key, size_bytes, created_at)
         VALUES ('arev_gc_1', ?, 1, '压缩包', 'file', 'application/octet-stream', ?, 4, ?)`,
        artifactId,
        r2Key,
        now,
      );
    });

    const sharePath = `/api/artifacts/${artifactId}/share`;
    const created = createArtifactShareResponseSchema.parse(
      await (await api(sharePath, "POST", { version: 1, expected_share_epoch: 0 })).json(),
    );
    const shareToken = created.url.split("/").at(-1)!;
    expect((await request(created.url)).status).toBe(200);

    // Delete synchronously revokes share and immediately blocks public URL & download.
    expect((await api(`/api/artifacts/${artifactId}`, "DELETE")).status).toBe(200);
    expect((await request(created.url)).status).toBe(404);
    expect((await request(`${created.url}/download/${created.share.binding_id}`)).status).toBe(404);

    // Restore within 30 days brings back private artifact & revisions WITHOUT restoring public link!
    await runInDurableObject(hub, async (instance) => {
      await instance.advanceClock(10 * 24 * 60 * 60_000);
    });
    const restoreRes = await api(`/api/artifacts/${artifactId}/restore`, "POST");
    expect(restoreRes.status).toBe(200);
    const restoreBody = (await restoreRes.json()) as {
      artifact: unknown;
      already_active: boolean;
    };
    expect(restoreBody.already_active).toBe(false);
    const restoredDetail = artifactDetailSchema.parse(restoreBody.artifact);
    expect(restoredDetail.artifact.id).toBe(artifactId);
    expect(restoredDetail.revisions).toHaveLength(1);
    const shareAfterRestore = artifactShareStateSchema.parse(await (await api(sharePath)).json());
    expect(shareAfterRestore.share).toBeNull();
    expect(shareAfterRestore.share_epoch).toBe(2); // incremented on create + delete, NEVER reset!
    expect((await request(created.url)).status).toBe(404);

    // Delete again and advance past 30-day window -> restore refused, GC retries on failure then deletes R2 object.
    expect((await api(`/api/artifacts/${artifactId}`, "DELETE")).status).toBe(200);
    await runInDurableObject(hub, async (instance) => {
      await instance.advanceClock(ARTIFACT_RETENTION_MS + 1_000);
    });
    expect((await api(`/api/artifacts/${artifactId}/restore`, "POST")).status).toBe(410);

    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now() + 10 * 24 * 60 * 60_000 + ARTIFACT_RETENTION_MS + 1_000;
      const failDelete = vi.fn(async () => {
        throw new Error("R2 503");
      });
      const firstGc = await runArtifactMediaGc(db, { delete: failDelete }, now);
      expect(firstGc).toEqual({
        purgedArtifacts: 1,
        deletedMedia: 0,
        keptReferencedMedia: 0,
        failedMedia: 1,
      });
      expect(await bindings.MEDIA.head(r2Key)).not.toBeNull();

      // Retry after backoff deletes R2 object cleanly.
      const secondGc = await runArtifactMediaGc(
        db,
        { delete: (k) => bindings.MEDIA.delete(k) },
        now + 2 * 60_000,
      );
      expect(secondGc).toEqual({
        purgedArtifacts: 0,
        deletedMedia: 1,
        keptReferencedMedia: 0,
        failedMedia: 0,
      });
      expect(await bindings.MEDIA.head(r2Key)).toBeNull();

      const audit = state.storage.sql
        .exec(`SELECT action FROM artifact_audit ORDER BY occurred_at ASC, rowid ASC`)
        .toArray();
      expect(audit.map((r) => r.action)).toEqual(
        expect.arrayContaining([
          "share_created",
          "share_revoked",
          "artifact_deleted",
          "artifact_restored",
          "artifact_purged",
          "media_delete_failed",
          "media_deleted",
        ]),
      );
      expect(JSON.stringify(audit)).not.toContain(shareToken);

      // Concurrent restore check against already-purged artifact returns not_found.
      const late = await db.transaction((tx) =>
        restoreArtifactWithLifecycle(tx, artifactId, now + 5 * 60_000),
      );
      expect(late).toEqual({ status: "not_found" });
    });
  });
});
