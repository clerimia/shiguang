import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { momentSchema } from "@shiguang/shared";
import {
  FROZEN_MIGRATION_CHECKSUMS,
  SHIGUANG_MIGRATIONS,
  assertPublishedMigrationsImmutable,
} from "../src/durable/migrations";
import {
  MOMENT_RETENTION_MS,
  restoreMomentWithLifecycle,
  runMomentMediaGc,
} from "../src/durable/moment-lifecycle";
import type { Env } from "../src/env";
import { app } from "../src/http/app";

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

const api = (cookie: string, path: string, options: { method?: string; body?: unknown } = {}) =>
  app.request(
    path,
    {
      method: options.method ?? "GET",
      headers: {
        cookie,
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    },
    bindings,
  );

const uploadPng = async (cookie: string, name = "photo.png", byte = 1) => {
  const form = new FormData();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, byte]);
  form.append("file", new File([png], name, { type: "image/png" }));
  const res = await app.request(
    "/api/moments/media",
    { method: "POST", headers: { cookie }, body: form },
    bindings,
  );
  expect(res.status).toBe(201);
  return (await res.json()) as {
    kind: "image";
    r2_key: string;
    url: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
  };
};

beforeEach(async () => {
  await reset();
});

describe("Moment deletion, restore, and media lifecycle (#28)", () => {
  it("blocks list, detail, references, and /api/media/:key immediately on delete and refuses old client_event_id resurrection", async () => {
    await assertPublishedMigrationsImmutable();
    expect(FROZEN_MIGRATION_CHECKSUMS[1]).toBe(
      "84b1453a9db927e2ff269a09a70f4850df61394f6fe6f0b82c1e0a5c710df64f",
    );
    expect(SHIGUANG_MIGRATIONS.length).toBeGreaterThanOrEqual(2);

    const cookie = await login();

    // 1. Pending upload is readable before commit so composer previews work.
    const uploaded = await uploadPng(cookie, "draft.png", 7);
    expect((await api(cookie, uploaded.url)).status).toBe(200);

    // 2. Arbitrary unattached R2 key cannot bypass authorization.
    const rogueKey = `moments/owner/${crypto.randomUUID()}.png`;
    await bindings.MEDIA.put(rogueKey, new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: "image/png" },
    });
    expect((await api(cookie, `/api/media/${rogueKey}`)).status).toBe(404);

    // 3. Create Moment with uploaded attachment and client_event_id.
    const createRes = await api(cookie, "/api/moments", {
      method: "POST",
      body: {
        content: "海边日落",
        client_event_id: "evt_life_001",
        attachments: [
          {
            kind: "image",
            r2_key: uploaded.r2_key,
            filename: uploaded.filename,
            mime_type: uploaded.mime_type,
            size_bytes: uploaded.size_bytes,
          },
        ],
      },
    });
    expect(createRes.status).toBe(201);
    const created = momentSchema.parse(await createRes.json());
    expect((await api(cookie, uploaded.url)).status).toBe(200);

    // 4. Delete Moment -> list, detail, handoff reference, and /api/media/:key are all blocked immediately.
    const delRes = await api(cookie, `/api/moments/${created.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });

    expect((await api(cookie, `/api/moments/${created.id}`)).status).toBe(404);
    const listBody = (await (await api(cookie, "/api/moments")).json()) as { items: unknown[] };
    expect(listBody.items).toEqual([]);
    expect((await api(cookie, uploaded.url)).status).toBe(404);

    const handoffRes = await api(cookie, "/api/chat/send", {
      method: "POST",
      body: { handoff_moment_ids: [created.id] },
    });
    expect(handoffRes.status).toBe(400);

    // 5. Retrying the old client_event_id must return deterministic non-resurrecting response (no 500 UNIQUE error).
    const retryRes = await api(cookie, "/api/moments", {
      method: "POST",
      body: { content: "离线重试", client_event_id: "evt_life_001" },
    });
    expect(retryRes.status).toBe(410);
    expect(await retryRes.json()).toMatchObject({
      error: { code: "MOMENT_DELETED" },
    });
    expect((await api(cookie, `/api/moments/${created.id}`)).status).toBe(404);

    // 6. Write-only capture webhook retry also does not resurrect.
    const rotateRes = await api(cookie, "/api/settings/moment-capture/rotate", {
      method: "POST",
    });
    expect(rotateRes.status).toBe(200);
    const { token } = (await rotateRes.json()) as { token: string };
    const capRes = await app.request(
      "/api/moments/capture",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ content: "webhook retry", client_event_id: "evt_life_001" }),
      },
      bindings,
    );
    expect(capRes.status).toBe(200);
    expect(await capRes.json()).toMatchObject({ id: created.id, created: false, deleted: true });

    // Confirm zero AI runs were triggered by capture/delete/retry.
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    await runInDurableObject(hub, async (_instance, state) => {
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS c FROM run_traces`).one().c).toBe(0);
    });
  });

  it("restores original moment, attachment order, tags, thread, and FTS within 30 days with zero AI triggers", async () => {
    const cookie = await login();
    const img1 = await uploadPng(cookie, "first.png", 11);
    const img2 = await uploadPng(cookie, "second.png", 22);

    const createRes = await api(cookie, "/api/moments", {
      method: "POST",
      body: {
        content: "旅行笔记 #海风",
        thread_title: "周末出游",
        tags: ["风景"],
        client_event_id: "evt_restore_001",
        attachments: [
          {
            kind: "image",
            r2_key: img1.r2_key,
            filename: img1.filename,
            mime_type: img1.mime_type,
            size_bytes: img1.size_bytes,
          },
          {
            kind: "image",
            r2_key: img2.r2_key,
            filename: img2.filename,
            mime_type: img2.mime_type,
            size_bytes: img2.size_bytes,
          },
        ],
      },
    });
    expect(createRes.status).toBe(201);
    const original = momentSchema.parse(await createRes.json());

    expect((await api(cookie, `/api/moments/${original.id}`, { method: "DELETE" })).status).toBe(
      200,
    );

    // Appears in trash with purge_after ~30 days out, hidden from normal list & search.
    const trashBody = (await (await api(cookie, "/api/moments/trash")).json()) as {
      items: Array<{ moment: { id: string }; deleted_at: string; purge_after: string }>;
    };
    expect(trashBody.items).toHaveLength(1);
    expect(trashBody.items[0]!.moment.id).toBe(original.id);
    expect(
      Date.parse(trashBody.items[0]!.purge_after) - Date.parse(trashBody.items[0]!.deleted_at),
    ).toBe(MOMENT_RETENTION_MS);

    // Advance 29 days (still inside restore window).
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    await runInDurableObject(hub, async (instance) => {
      await instance.advanceClock(29 * 24 * 60 * 60_000);
    });

    const restoreRes = await api(cookie, `/api/moments/${original.id}/restore`, { method: "POST" });
    expect(restoreRes.status).toBe(200);
    const restoreBody = (await restoreRes.json()) as {
      moment: ReturnType<typeof momentSchema.parse>;
      already_active: boolean;
    };
    expect(restoreBody.already_active).toBe(false);
    expect(restoreBody.moment.id).toBe(original.id);
    expect(restoreBody.moment.thread_id).toBe(original.thread_id);
    expect(restoreBody.moment.thread_title).toBe("周末出游");
    expect(restoreBody.moment.tags).toEqual(original.tags);
    expect(restoreBody.moment.attachments.map((a) => a.r2_key)).toEqual([img1.r2_key, img2.r2_key]);

    // Media accessible again, searchable again, only one moment exists, and zero AI ran.
    expect((await api(cookie, img1.url)).status).toBe(200);
    expect((await api(cookie, img2.url)).status).toBe(200);
    const searchBody = (await (await api(cookie, "/api/moments?q=旅行笔记")).json()) as {
      items: Array<{ id: string }>;
    };
    expect(searchBody.items.map((m) => m.id)).toEqual([original.id]);

    // Repeating restore is idempotent (no duplicate).
    const dupRestore = (await (
      await api(cookie, `/api/moments/${original.id}/restore`, { method: "POST" })
    ).json()) as { moment: { id: string }; already_active: boolean };
    expect(dupRestore.already_active).toBe(true);
    expect(dupRestore.moment.id).toBe(original.id);

    await runInDurableObject(hub, async (_instance, state) => {
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS c FROM moments`).one().c).toBe(1);
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS c FROM run_traces`).one().c).toBe(0);
      expect(
        state.storage.sql
          .exec(`SELECT COUNT(*) AS c FROM moment_deletion_audit WHERE action = 'restored'`)
          .one().c,
      ).toBe(1);
    });
  });

  it("handles 30-day window expiry, concurrent restore vs GC, shared attachments, R2 delete retries, and purged tombstones", async () => {
    const cookie = await login();
    const sharedImg = await uploadPng(cookie, "shared.png", 33);
    const exclusiveImg = await uploadPng(cookie, "exclusive.png", 44);

    // Moment A owns both exclusiveImg and sharedImg; Moment B shares sharedImg.
    const resA = await api(cookie, "/api/moments", {
      method: "POST",
      body: {
        content: "moment A",
        client_event_id: "evt_purge_a",
        attachments: [
          {
            kind: "image",
            r2_key: exclusiveImg.r2_key,
            filename: exclusiveImg.filename,
            mime_type: exclusiveImg.mime_type,
            size_bytes: exclusiveImg.size_bytes,
          },
          {
            kind: "image",
            r2_key: sharedImg.r2_key,
            filename: sharedImg.filename,
            mime_type: sharedImg.mime_type,
            size_bytes: sharedImg.size_bytes,
          },
        ],
      },
    });
    const momentA = momentSchema.parse(await resA.json());

    const resB = await api(cookie, "/api/moments", {
      method: "POST",
      body: {
        content: "moment B",
        attachments: [
          {
            kind: "image",
            r2_key: sharedImg.r2_key,
            filename: sharedImg.filename,
            mime_type: sharedImg.mime_type,
            size_bytes: sharedImg.size_bytes,
          },
        ],
      },
    });
    const momentB = momentSchema.parse(await resB.json());

    // Delete Moment A: exclusiveImg becomes 404 immediately, sharedImg stays 200 because Moment B is active.
    expect((await api(cookie, `/api/moments/${momentA.id}`, { method: "DELETE" })).status).toBe(
      200,
    );
    expect((await api(cookie, exclusiveImg.url)).status).toBe(404);
    expect((await api(cookie, sharedImg.url)).status).toBe(200);

    // Advance past 30-day window.
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    await runInDurableObject(hub, async (instance) => {
      await instance.advanceClock(MOMENT_RETENTION_MS + 1_000);
    });

    // Restore after 30 days is refused with 410.
    expect(
      (await api(cookie, `/api/moments/${momentA.id}/restore`, { method: "POST" })).status,
    ).toBe(410);

    // First GC attempt simulates transient R2 delete failure for exclusiveImg.
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now() + MOMENT_RETENTION_MS + 1_000;
      const failMedia = {
        delete: vi.fn(async (key: string) => {
          if (key === exclusiveImg.r2_key) throw new Error("R2 transient 503");
          await bindings.MEDIA.delete(key);
        }),
      };
      const first = await runMomentMediaGc(db, failMedia, now);
      expect(first).toEqual({
        purgedMoments: 1,
        queuedPendingUploads: 0,
        deletedMedia: 0,
        keptReferencedMedia: 1,
        failedMedia: 1,
      });
      // sharedImg was never passed to delete.
      expect(failMedia.delete).toHaveBeenCalledTimes(1);
      expect(failMedia.delete).toHaveBeenCalledWith(exclusiveImg.r2_key);

      // Immediate retry before backoff does not re-attempt yet; after backoff it succeeds.
      const beforeBackoff = await runMomentMediaGc(
        db,
        { delete: (k) => bindings.MEDIA.delete(k) },
        now + 1000,
      );
      expect(beforeBackoff.deletedMedia).toBe(0);

      const afterBackoff = await runMomentMediaGc(
        db,
        { delete: (k) => bindings.MEDIA.delete(k) },
        now + 2 * 60_000,
      );
      expect(afterBackoff).toEqual({
        purgedMoments: 0,
        queuedPendingUploads: 0,
        deletedMedia: 1,
        keptReferencedMedia: 0,
        failedMedia: 0,
      });

      // Repeating GC is idempotent and leaves sharedImg intact.
      const repeat = await runMomentMediaGc(
        db,
        { delete: (k) => bindings.MEDIA.delete(k) },
        now + 5 * 60_000,
      );
      expect(repeat).toEqual({
        purgedMoments: 0,
        queuedPendingUploads: 0,
        deletedMedia: 0,
        keptReferencedMedia: 0,
        failedMedia: 0,
      });

      const auditActions = (
        await db.all<{ action: string }>(
          `SELECT action FROM moment_deletion_audit ORDER BY occurred_at ASC, rowid ASC`,
        )
      ).map((r) => r.action);
      expect(auditActions).toEqual(
        expect.arrayContaining([
          "deleted",
          "purged",
          "media_kept_referenced",
          "media_delete_failed",
          "media_deleted",
        ]),
      );
    });

    // Exclusive object is gone from R2, shared object still exists and serves Moment B.
    expect(await bindings.MEDIA.head(exclusiveImg.r2_key)).toBeNull();
    expect(await bindings.MEDIA.head(sharedImg.r2_key)).not.toBeNull();
    expect((await api(cookie, sharedImg.url)).status).toBe(200);
    expect((await api(cookie, `/api/moments/${momentB.id}`)).status).toBe(200);

    // Retrying old client_event_id even AFTER purge still refuses to resurrect!
    const afterPurgeRetry = await api(cookie, "/api/moments", {
      method: "POST",
      body: { content: "should stay tombstoned", client_event_id: "evt_purge_a" },
    });
    expect(afterPurgeRetry.status).toBe(410);

    // Concurrent restore vs GC on another moment produces a deterministic outcome (restored, media preserved).
    const raceImg = await uploadPng(cookie, "race.png", 55);
    const raceRes = await api(cookie, "/api/moments", {
      method: "POST",
      body: {
        content: "race moment",
        attachments: [
          {
            kind: "image",
            r2_key: raceImg.r2_key,
            filename: raceImg.filename,
            mime_type: raceImg.mime_type,
            size_bytes: raceImg.size_bytes,
          },
        ],
      },
    });
    const raceMoment = momentSchema.parse(await raceRes.json());
    expect((await api(cookie, `/api/moments/${raceMoment.id}`, { method: "DELETE" })).status).toBe(
      200,
    );

    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const t = Date.now() + 2 * MOMENT_RETENTION_MS;
      const deleteSpy = vi.fn((key: string) => bindings.MEDIA.delete(key));
      const [restoreOutcome, gcOutcome] = await Promise.all([
        db.transaction((tx) => restoreMomentWithLifecycle(tx, raceMoment.id, t - 10_000)),
        runMomentMediaGc(db, { delete: deleteSpy }, t),
      ]);
      if (restoreOutcome.status === "restored") {
        expect(gcOutcome.purgedMoments).toBe(0);
        expect(deleteSpy).not.toHaveBeenCalledWith(raceImg.r2_key);
        expect(await bindings.MEDIA.head(raceImg.r2_key)).not.toBeNull();
      } else {
        expect(restoreOutcome.status).toBe("expired");
        expect(gcOutcome.purgedMoments).toBe(1);
      }
    });
  });

  it("handles multipart /api/moments/capture tombstone retry (soft-deleted & purged) with 200 and cleans up temporary R2 upload", async () => {
    const cookie = await login();
    const rotateRes = await api(cookie, "/api/settings/moment-capture/rotate", {
      method: "POST",
    });
    expect(rotateRes.status).toBe(200);
    const { token } = (await rotateRes.json()) as { token: string };

    // Create and soft-delete a Moment carrying evt_mp_tomb_001.
    const createRes = await api(cookie, "/api/moments", {
      method: "POST",
      body: { content: "将被软删的记录", client_event_id: "evt_mp_tomb_001" },
    });
    expect(createRes.status).toBe(201);
    const created = momentSchema.parse(await createRes.json());
    expect((await api(cookie, `/api/moments/${created.id}`, { method: "DELETE" })).status).toBe(
      200,
    );

    const beforeKeys = (await bindings.MEDIA.list()).objects.map((obj) => obj.key);

    // Soft-deleted tombstone retry via multipart/form-data with PNG file returns 200 and leaves no orphan upload.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
    const formSoft = new FormData();
    formSoft.append("content", "multipart soft tombstone retry");
    formSoft.append("client_event_id", "evt_mp_tomb_001");
    formSoft.append("files", new File([pngBytes], "retry-soft.png", { type: "image/png" }));

    const softRes = await app.request(
      "/api/moments/capture",
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: formSoft,
      },
      bindings,
    );
    expect(softRes.status).toBe(200);
    expect(await softRes.json()).toMatchObject({
      id: created.id,
      created: false,
      deleted: true,
    });
    expect((await bindings.MEDIA.list()).objects.map((obj) => obj.key)).toEqual(beforeKeys);
    expect(
      (
        await api(cookie, "/api/moments", {
          method: "POST",
          body: { content: "normal retry", client_event_id: "evt_mp_tomb_001" },
        })
      ).status,
    ).toBe(410);

    // Purge past retention window so only the permanent tombstone row remains, then retry via multipart again.
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await runMomentMediaGc(
        db,
        { delete: (key) => bindings.MEDIA.delete(key) },
        Date.now() + 2 * MOMENT_RETENTION_MS,
      );
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS c FROM moments`).one().c).toBe(0);
    });

    const formPurged = new FormData();
    formPurged.append("content", "multipart purged tombstone retry");
    formPurged.append("client_event_id", "evt_mp_tomb_001");
    formPurged.append("files", new File([pngBytes], "retry-purged.png", { type: "image/png" }));

    const purgedRes = await app.request(
      "/api/moments/capture",
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: formPurged,
      },
      bindings,
    );
    expect(purgedRes.status).toBe(200);
    expect(await purgedRes.json()).toMatchObject({
      id: created.id,
      created: false,
      deleted: true,
    });
    expect((await bindings.MEDIA.list()).objects.map((obj) => obj.key)).toEqual(beforeKeys);
    expect(
      (
        await api(cookie, "/api/moments", {
          method: "POST",
          body: { content: "normal retry after purge", client_event_id: "evt_mp_tomb_001" },
        })
      ).status,
    ).toBe(410);
  });
});
