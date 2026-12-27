import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TEXT_ARTIFACT_BYTES,
  publishArtifact,
  sanitizeFileArtifactMime,
} from "../src/durable/artifact-publication";
import {
  deleteArtifact,
  gcDeletedArtifacts,
  getArtifactDetail,
  getArtifactRevision,
  listArtifactRefsForRun,
  listArtifactRevisionsForTask,
  listArtifacts,
  publishArtifactRecord,
  readArtifact,
  safeDownloadMime,
  scanOrphanArtifactObjects,
} from "../src/durable/repos/artifacts";
import { initializeSchema } from "../src/durable/schema";
import type { SqliteDatabase } from "../src/durable/sqlite";
import type { Env } from "../src/env";
import { sha256Hex } from "../src/lib/secrets";
import { parseStrictVersion } from "../src/http/routes/artifacts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const GIF_BYTES = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function withSqliteDb(fn: (db: SqliteDatabase) => Promise<void>): Promise<void> {
  const bindings = env as unknown as Env;
  const stub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  await runInDurableObject(stub, async (_instance, state) => {
    const db = new DurableObjectSqliteDatabase(state.storage);
    await db.exec("PRAGMA foreign_keys = ON;");
    await initializeSchema(db);
    await fn(db);
  });
}

function createMemoryR2() {
  const store = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    store,
    put: vi.fn(
      async (
        key: string,
        value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
        options?: R2PutOptions,
      ) => {
        if (options?.onlyIf instanceof Headers && options.onlyIf.get("If-None-Match") === "*") {
          if (store.has(key)) return null;
        }
        const bytes =
          value instanceof Uint8Array
            ? new Uint8Array(value)
            : typeof value === "string"
              ? new TextEncoder().encode(value)
              : new Uint8Array(value as ArrayBuffer);
        const contentType =
          options?.httpMetadata && !(options.httpMetadata instanceof Headers)
            ? (options.httpMetadata.contentType ?? "application/octet-stream")
            : "application/octet-stream";
        store.set(key, { bytes, contentType });
        return { key } as R2Object;
      },
    ),
    delete: vi.fn(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    }),
  };
}

describe("RFC-0008 artifacts repository and publication", () => {
  let media: ReturnType<typeof createMemoryR2>;

  beforeEach(() => {
    media = createMemoryR2();
  });

  const makeDeps = (
    db: SqliteDatabase,
    overrides: Partial<Parameters<typeof publishArtifact>[0]> = {},
  ): Parameters<typeof publishArtifact>[0] => ({
    db,
    media: media as unknown as Pick<R2Bucket, "put" | "delete">,
    now: 1_700_000_000_000,
    readMachine: vi.fn(async ({ path }) => {
      const bytes = new TextEncoder().encode("hello");
      return {
        path,
        filename: path,
        mimeType: "text/plain",
        sizeBytes: bytes.byteLength,
        contentBase64: toBase64(bytes),
        sha256: await sha256Hex(bytes),
      };
    }),
    broadcast: vi.fn(async () => true),
    ...overrides,
  });

  it("creates v1 web artifacts with text/html default, share_epoch 0, and null base_version", () =>
    withSqliteDb(async (db) => {
      const deps = makeDeps(db);
      const res = await publishArtifact(deps, {
        title: "交互图",
        type: "web",
        content_text: "<!doctype html><h1>Hi</h1>",
        summary: "首版",
        taskId: "task_1",
        runId: "run_1",
      });

      expect(res.isNew).toBe(true);
      expect(res.artifact.type).toBe("web");
      expect(res.artifact.mime_type).toBe("text/html");
      expect(res.artifact.current_version).toBe(1);
      expect(res.revision.base_version).toBeNull();
      expect(res.revision.title).toBe("交互图");
      expect(res.revision.type).toBe("web");
      expect(res.revision.summary).toBe("首版");

      const row = await db.get<{ share_epoch: number }>(
        `SELECT share_epoch FROM artifacts WHERE id = ?`,
        res.artifact.id,
      );
      expect(Number(row?.share_epoch)).toBe(0);
      expect(deps.broadcast).toHaveBeenCalledTimes(1);
    }));

  it("preserves per-revision metadata and never inherits previous provenance", () =>
    withSqliteDb(async (db) => {
      const deps = makeDeps(db, { now: 100 });
      const v1 = await publishArtifact(deps, {
        title: "一版文档",
        type: "document",
        language: "markdown",
        summary: "一版摘要",
        source_machine_id: "mach_1",
        source_machine_path: "/work/a.md",
        taskId: "task_1",
        runId: "run_1",
      });

      const v2 = await publishArtifact(makeDeps(db, { now: 200 }), {
        artifact_id: v1.artifact.id,
        base_version: 1,
        expected_current_version: 1,
        title: "二版网页",
        type: "web",
        content_text: "<h1>v2</h1>",
        taskId: null,
        runId: "run_2",
      });

      const v3 = await publishArtifact(makeDeps(db, { now: 300 }), {
        artifact_id: v1.artifact.id,
        base_version: 1,
        expected_current_version: 2,
        title: "三版基于一版",
        type: "document",
        content_text: "# v3",
        taskId: "task_3",
        runId: "run_3",
      });

      expect(v2.revision.version).toBe(2);
      expect(v2.revision.base_version).toBe(1);
      expect(v2.revision.task_id).toBeNull();
      expect(v2.revision.run_id).toBe("run_2");
      expect(v2.revision.source_machine_id).toBeNull();
      expect(v2.revision.source_machine_path).toBeNull();
      expect(v2.revision.language).toBeNull();
      expect(v2.revision.summary).toBe("");

      expect(v3.revision.version).toBe(3);
      expect(v3.revision.base_version).toBe(1);

      const readV1 = await getArtifactRevision(db, v1.artifact.id, 1);
      expect(readV1?.revision).toMatchObject({
        version: 1,
        title: "一版文档",
        type: "document",
        language: "markdown",
        summary: "一版摘要",
        base_version: null,
        task_id: "task_1",
        run_id: "run_1",
        source_machine_id: "mach_1",
        source_machine_path: "/work/a.md",
      });

      // Task query reads artifact_revisions directly so task_1 still sees v1.
      const t1Outputs = await listArtifactRevisionsForTask(db, "task_1");
      expect(t1Outputs.map((r) => `${r.artifact_id}@v${r.version}`)).toEqual([
        `${v1.artifact.id}@v1`,
      ]);
      expect(await listArtifactRefsForRun(db, "run_3")).toEqual([
        { artifact_id: v1.artifact.id, version: 3 },
      ]);
    }));

  it("rejects stale expected_current_version with 409, missing IDs/baselines with 404, and bad XOR/version args with 400", () =>
    withSqliteDb(async (db) => {
      const deps = makeDeps(db);
      const v1 = await publishArtifact(deps, {
        title: "v1",
        type: "document",
        content_text: "one",
      });
      await publishArtifact(deps, {
        artifact_id: v1.artifact.id,
        base_version: 1,
        expected_current_version: 1,
        title: "v2",
        type: "document",
        content_text: "two",
      });

      // Concurrent revisions observing head=2 from base=1: only one succeeds.
      const attempts = await Promise.allSettled([
        publishArtifact(deps, {
          artifact_id: v1.artifact.id,
          base_version: 1,
          expected_current_version: 2,
          title: "race-a",
          type: "document",
          content_text: "a",
        }),
        publishArtifact(deps, {
          artifact_id: v1.artifact.id,
          base_version: 1,
          expected_current_version: 2,
          title: "race-b",
          type: "document",
          content_text: "b",
        }),
      ]);
      expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = attempts.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
      expect(String(rejected.reason.message)).toContain("v3");

      await expect(
        publishArtifact(deps, {
          artifact_id: "art_missing",
          base_version: 1,
          expected_current_version: 1,
          title: "nope",
          type: "document",
          content_text: "x",
        }),
      ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });

      await expect(
        publishArtifact(deps, {
          artifact_id: v1.artifact.id,
          base_version: 99,
          expected_current_version: 3,
          title: "bad-base",
          type: "document",
          content_text: "x",
        }),
      ).rejects.toMatchObject({ status: 404, code: "BASE_VERSION_NOT_FOUND" });

      await deleteArtifact(db, v1.artifact.id, 999);
      await expect(
        publishArtifact(deps, {
          artifact_id: v1.artifact.id,
          base_version: 1,
          expected_current_version: 3,
          title: "after-delete",
          type: "document",
          content_text: "x",
        }),
      ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });

      // Strict XOR
      await expect(
        publishArtifact(deps, {
          title: "both",
          type: "document",
          content_text: "x",
          source_machine_path: "/x.md",
        }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        publishArtifact(deps, {
          title: "neither",
          type: "document",
        }),
      ).rejects.toMatchObject({ status: 400 });

      // Creation must not include base_version / expected_current_version
      await expect(
        publishArtifactRecord(
          db,
          {
            baseVersion: 1,
            title: "bad-create",
            type: "document",
            contentText: "x",
            sizeBytes: 1,
          },
          1,
        ),
      ).rejects.toMatchObject({ status: 400 });
    }));

  it("enforces 1 MiB UTF-8 byte limit for text/web without truncation", () =>
    withSqliteDb(async (db) => {
      // 400,000 Chinese characters = 1,200,000 UTF-8 bytes (> 1 MiB, even though JS length < 1M).
      const oversize = "中".repeat(400_000);
      expect(new TextEncoder().encode(oversize).byteLength).toBeGreaterThan(
        MAX_TEXT_ARTIFACT_BYTES,
      );
      await expect(
        publishArtifact(makeDeps(db), {
          title: "太大",
          type: "web",
          content_text: oversize,
        }),
      ).rejects.toMatchObject({ status: 400, code: "ARTIFACT_TOO_LARGE" });
    }));

  it("validates magic bytes for file images and classifies categories before pagination", () =>
    withSqliteDb(async (db) => {
      const readMachine = vi.fn(async ({ path }: { path: string }) => {
        const map: Record<string, { bytes: Uint8Array; mime: string }> = {
          "real.png": { bytes: PNG_BYTES, mime: "application/octet-stream" },
          "real.jpg": { bytes: JPEG_BYTES, mime: "image/jpeg" },
          "real.gif": { bytes: GIF_BYTES, mime: "image/gif" },
          "real.webp": { bytes: WEBP_BYTES, mime: "image/webp" },
          "fake-svg.png": {
            bytes: new TextEncoder().encode("<svg onload=alert(1)></svg>"),
            mime: "image/png",
          },
          "fake-html.png": {
            bytes: new TextEncoder().encode("<!doctype html><script>alert(1)</script>"),
            mime: "text/html",
          },
        };
        const entry = map[path]!;
        return {
          path,
          filename: path,
          mimeType: entry.mime,
          sizeBytes: entry.bytes.byteLength,
          contentBase64: toBase64(entry.bytes),
          sha256: await sha256Hex(entry.bytes),
        };
      });

      const png = await publishArtifact(makeDeps(db, { readMachine, now: 100 }), {
        title: "png",
        type: "file",
        source_machine_path: "real.png",
      });
      const jpg = await publishArtifact(makeDeps(db, { readMachine, now: 200 }), {
        title: "jpg",
        type: "file",
        source_machine_path: "real.jpg",
      });
      const gif = await publishArtifact(makeDeps(db, { readMachine, now: 300 }), {
        title: "gif",
        type: "file",
        source_machine_path: "real.gif",
      });
      const webp = await publishArtifact(makeDeps(db, { readMachine, now: 400 }), {
        title: "webp",
        type: "file",
        source_machine_path: "real.webp",
      });
      const forgedSvg = await publishArtifact(makeDeps(db, { readMachine, now: 500 }), {
        title: "forged-svg",
        type: "file",
        mime_type: "image/png",
        source_machine_path: "fake-svg.png",
      });
      const forgedHtml = await publishArtifact(makeDeps(db, { readMachine, now: 600 }), {
        title: "forged-html",
        type: "file",
        mime_type: "text/html",
        source_machine_path: "fake-html.png",
      });
      const forgedInline = await publishArtifact(makeDeps(db, { readMachine, now: 700 }), {
        title: "forged-inline",
        type: "file",
        mime_type: "image/png",
        content_text: "<svg></svg>",
      });
      await publishArtifact(makeDeps(db, { readMachine, now: 800 }), {
        title: "doc",
        type: "document",
        content_text: "# hi",
      });
      await publishArtifact(makeDeps(db, { readMachine, now: 900 }), {
        title: "code",
        type: "code",
        content_text: "const x = 1;",
      });
      await publishArtifact(makeDeps(db, { readMachine, now: 1000 }), {
        title: "data",
        type: "data",
        content_text: "{}",
      });
      await publishArtifact(makeDeps(db, { readMachine, now: 1100 }), {
        title: "page",
        type: "web",
        content_text: "<p>ok</p>",
      });

      expect(png.artifact.mime_type).toBe("image/png");
      expect(jpg.artifact.mime_type).toBe("image/jpeg");
      expect(gif.artifact.mime_type).toBe("image/gif");
      expect(webp.artifact.mime_type).toBe("image/webp");
      expect(forgedSvg.artifact.mime_type).toBe("application/octet-stream");
      expect(forgedHtml.artifact.mime_type).toBe("application/octet-stream");
      expect(forgedHtml.artifact.type).toBe("file");
      expect(forgedInline.artifact.mime_type).toBe("application/octet-stream");
      expect(sanitizeFileArtifactMime("image/svg+xml", new TextEncoder().encode("<svg/>"))).toBe(
        "application/octet-stream",
      );

      const images = await listArtifacts(db, { category: "image", limit: 2 });
      expect(images.items.map((a) => a.title)).toEqual(["webp", "gif"]);
      expect(images.next_cursor).not.toBeNull();
      const imagesPage2 = await listArtifacts(db, {
        category: "image",
        limit: 2,
        cursor: images.next_cursor!,
      });
      expect(imagesPage2.items.map((a) => a.title)).toEqual(["jpg", "png"]);
      expect(imagesPage2.next_cursor).toBeNull();

      const files = await listArtifacts(db, { category: "file", limit: 20 });
      expect(files.items.map((a) => a.title).sort()).toEqual([
        "code",
        "forged-html",
        "forged-inline",
        "forged-svg",
      ]);

      expect((await listArtifacts(db, { category: "web" })).items.map((a) => a.title)).toEqual([
        "page",
      ]);
      expect((await listArtifacts(db, { category: "document" })).items.map((a) => a.title)).toEqual(
        ["doc"],
      );
      expect((await listArtifacts(db, { category: "data" })).items.map((a) => a.title)).toEqual([
        "data",
      ]);

      await expect(listArtifacts(db, { type: "web", category: "web" })).rejects.toMatchObject({
        status: 400,
      });
    }));

  it("checks expectedSha256 on getArtifactRevision and readArtifact", () =>
    withSqliteDb(async (db) => {
      const res = await publishArtifact(makeDeps(db), {
        title: "sha",
        type: "document",
        content_text: "hello",
      });
      const ok = await getArtifactRevision(db, res.artifact.id, 1, res.revision.sha256);
      expect(ok?.revision.sha256).toBe(res.revision.sha256);

      await expect(
        getArtifactRevision(db, res.artifact.id, 1, "0".repeat(64)),
      ).rejects.toMatchObject({ status: 409, code: "SHA256_MISMATCH" });
      await expect(
        readArtifact(db, res.artifact.id, undefined, "f".repeat(64)),
      ).rejects.toMatchObject({ status: 409, code: "SHA256_MISMATCH" });
    }));

  it("cleans up unreferenced R2 object on SQLite failure and keeps it when broadcast fails", async () => {
    await withSqliteDb(async (db) => {
      const deps = makeDeps(db);
      const first = await publishArtifact(deps, {
        title: "v1",
        type: "file",
        source_machine_path: "a.bin",
      });
      const before = await getArtifactDetail(db, first.artifact.id);
      await db.exec("CREATE UNIQUE INDEX one_rev_only ON artifact_revisions(artifact_id)");
      await expect(
        publishArtifact(deps, {
          artifact_id: first.artifact.id,
          base_version: 1,
          expected_current_version: 1,
          title: "v2",
          type: "file",
          source_machine_path: "b.bin",
        }),
      ).rejects.toThrow();
      expect(await getArtifactDetail(db, first.artifact.id)).toEqual(before);
      expect([...media.store.keys()]).toEqual([first.revision.r2_key]);
    });

    // Broadcast failure must not roll back or reject a committed publication.
    await withSqliteDb(async (db2) => {
      const committed = await publishArtifact(
        makeDeps(db2, {
          broadcast: vi.fn(async () => {
            throw new Error("ws down");
          }),
        }),
        { title: "ok", type: "document", content_text: "saved" },
      );
      expect(await getArtifactDetail(db2, committed.artifact.id)).not.toBeNull();
    });
  });

  it("reclaims deleted artifact objects after 10 minutes and retains revisions on R2 error", () =>
    withSqliteDb(async (db) => {
      const t0 = 1_000_000;
      const a = await publishArtifact(makeDeps(db, { now: t0 }), {
        title: "del-me",
        type: "file",
        source_machine_path: "a.bin",
      });
      const key = a.revision.r2_key!;
      expect(media.store.has(key)).toBe(true);

      await deleteArtifact(db, a.artifact.id, t0);
      // Too recent (< 10 min)
      const early = await gcDeletedArtifacts(db, media, t0 + 9 * 60_000);
      expect(early.deletedArtifacts).toBe(0);
      expect(media.store.has(key)).toBe(true);

      // Simulate R2 failure -> revisions kept for retry
      media.delete.mockRejectedValueOnce(new Error("r2 transient"));
      const failedRun = await gcDeletedArtifacts(db, media, t0 + 11 * 60_000);
      expect(failedRun.failedArtifacts).toBe(1);
      const stillThere = await db.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM artifact_revisions WHERE artifact_id = ?`,
        a.artifact.id,
      );
      expect(Number(stillThere?.count)).toBe(1);

      // Retry succeeds and deletes object + revision row
      const okRun = await gcDeletedArtifacts(db, media, t0 + 12 * 60_000);
      expect(okRun).toEqual({
        deletedArtifacts: 1,
        deletedObjects: 1,
        deletedRevisions: 1,
        failedArtifacts: 0,
      });
      expect(media.store.has(key)).toBe(false);
    }));

  it("forces safeDownloadMime to octet-stream for active content and parses versions strictly", () => {
    expect(safeDownloadMime("text/html", false)).toBe("application/octet-stream");
    expect(safeDownloadMime("text/html; charset=utf-8", false)).toBe("application/octet-stream");
    expect(safeDownloadMime("image/svg+xml", true)).toBe("application/octet-stream");
    expect(safeDownloadMime("application/javascript", false)).toBe("application/octet-stream");
    expect(safeDownloadMime("text/javascript", false)).toBe("application/octet-stream");
    expect(safeDownloadMime("application/xml", false)).toBe("application/octet-stream");
    expect(safeDownloadMime("image/png", false)).toBe("application/octet-stream");
    expect(safeDownloadMime("image/png", true)).toBe("image/png");
    expect(safeDownloadMime("text/markdown", false)).toBe("text/markdown");
    expect(safeDownloadMime("application/json", false)).toBe("application/json");
    expect(safeDownloadMime("application/pdf", false)).toBe("application/pdf");

    expect(parseStrictVersion("1")).toBe(1);
    expect(parseStrictVersion("42")).toBe(42);
    for (const bad of ["0", "-1", "1.5", "01", "1abc", "", "99999999999999999999"]) {
      expect(() => parseStrictVersion(bad)).toThrow();
    }
  });

  it("scans and deletes only aged unreferenced artifacts/ orphan objects in R2", () =>
    withSqliteDb(async (db) => {
      const now = 2_000_000;
      const published = await publishArtifact(makeDeps(db, { now }), {
        title: "referenced",
        type: "file",
        source_machine_path: "keep.bin",
      });
      const referencedKey = published.revision.r2_key!;
      const recentOrphanKey = "artifacts/orphan-recent/1/blob";
      const agedOrphanKey = "artifacts/orphan-aged/1/blob";
      const unrelatedKey = "moments/owner/keep.png";

      const listObjects = [
        { key: referencedKey, uploaded: new Date(now - 60 * 60_000) },
        { key: recentOrphanKey, uploaded: new Date(now - 5 * 60_000) },
        { key: agedOrphanKey, uploaded: new Date(now - 15 * 60_000) },
      ];
      media.store.set(recentOrphanKey, {
        bytes: new Uint8Array([1]),
        contentType: "application/octet-stream",
      });
      media.store.set(agedOrphanKey, {
        bytes: new Uint8Array([2]),
        contentType: "application/octet-stream",
      });
      media.store.set(unrelatedKey, {
        bytes: new Uint8Array([3]),
        contentType: "image/png",
      });

      const listMock = vi.fn(async (options?: R2ListOptions) => {
        expect(options?.prefix).toBe("artifacts/");
        return {
          objects: listObjects as unknown as R2Object[],
          truncated: false,
          delimitedPrefixes: [],
        } as R2Objects;
      });

      const result = await scanOrphanArtifactObjects(
        db,
        { list: listMock, delete: media.delete },
        now,
      );

      expect(result).toEqual({ scanned: 3, deleted: 1, skippedRecent: 1 });
      expect(media.store.has(referencedKey)).toBe(true);
      expect(media.store.has(recentOrphanKey)).toBe(true);
      expect(media.store.has(agedOrphanKey)).toBe(false);
      expect(media.store.has(unrelatedKey)).toBe(true);
      expect(media.delete).toHaveBeenCalledTimes(1);
      expect(media.delete).toHaveBeenCalledWith(agedOrphanKey);
    }));

  it("paginates same-millisecond artifacts without skipping via composite cursor", () =>
    withSqliteDb(async (db) => {
      const sameTs = 1_700_000_000_000;
      const ids = ["art_c", "art_b", "art_a"];
      for (const id of ids) {
        await publishArtifactRecord(
          db,
          {
            newArtifactId: id,
            title: `item-${id}`,
            type: "document",
            contentText: id,
            sizeBytes: id.length,
          },
          sameTs,
        );
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 4; i++) {
        const page = await listArtifacts(db, { limit: 1, cursor });
        seen.push(...page.items.map((item) => item.id));
        if (!page.next_cursor) break;
        expect(page.next_cursor).toContain("|");
        cursor = page.next_cursor;
      }

      expect(seen).toEqual(["art_c", "art_b", "art_a"]);

      // Legacy plain ISO cursor remains supported as a fallback.
      const fallbackPage = await listArtifacts(db, {
        cursor: new Date(sameTs + 1).toISOString(),
        limit: 10,
      });
      expect(fallbackPage.items.map((item) => item.id)).toEqual(["art_c", "art_b", "art_a"]);
    }));

  it("filters listArtifacts by task_id across all revisions, not just head", () =>
    withSqliteDb(async (db) => {
      const t0 = 1_700_000_000_000;
      const created = await publishArtifactRecord(
        db,
        {
          newArtifactId: "art_multi_task",
          title: "v1",
          type: "document",
          contentText: "first",
          sizeBytes: 5,
          taskId: "task_alpha",
        },
        t0,
      );
      await publishArtifactRecord(
        db,
        {
          artifactId: created.artifact.id,
          baseVersion: 1,
          expectedCurrentVersion: 1,
          title: "v2",
          type: "document",
          contentText: "second",
          sizeBytes: 6,
          taskId: "task_beta",
        },
        t0 + 1000,
      );

      const alphaItems = await listArtifacts(db, { taskId: "task_alpha" });
      const betaItems = await listArtifacts(db, { taskId: "task_beta" });
      const otherItems = await listArtifacts(db, { taskId: "task_gamma" });

      expect(alphaItems.items.map((i) => i.id)).toEqual(["art_multi_task"]);
      expect(betaItems.items.map((i) => i.id)).toEqual(["art_multi_task"]);
      expect(otherItems.items).toEqual([]);
    }));
});
