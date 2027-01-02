import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  createShiguangExtension,
  ShiguangRunBufferDoc,
  ShiguangSessionMetaDoc,
  type ShiguangHost,
  UserInputEntry,
} from "../src/agent/pi-extension";
import { publishArtifact } from "../src/durable/artifact-publication";
import {
  getArtifactDetail,
  getArtifactRevision,
  listArtifactsForTask,
  publishArtifactRecord,
} from "../src/durable/repos/artifacts";
import { createTaskRow, createTaskRunRow, getTaskRunRow } from "../src/durable/repos/tasks";
import type { Env } from "../src/env";
import worker from "../src/index";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";

const bindings = env as unknown as Env;
const aHash = "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb";
const bHash = "3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d";
const okHash = "2689367b205c16ce32ed4200942b8b8b1e262dfc70d9bc9fbc77c49699a4f1df";

const withPublisher = async (
  test: (deps: Parameters<typeof publishArtifact>[0]) => Promise<void>,
) => {
  const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
  return runInDurableObject(hub, async (instance, state) => {
    await instance.bootstrap();
    await test({
      db: new DurableObjectSqliteDatabase(state.storage),
      media: bindings.MEDIA,
      now: Date.now(),
      readMachine: vi.fn(async ({ path }: { path: string }) => ({
        path,
        filename: path,
        mimeType: "application/octet-stream",
        sizeBytes: 1,
        contentBase64: btoa(path[0]!),
        sha256: path.startsWith("a") ? aHash : bHash,
      })),
      broadcast: vi.fn(async () => true),
    });
  });
};

describe("artifact publication", () => {
  it("requires a task revision to use a referenced base while checking the live head separately", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (instance) => {
      await instance.bootstrap();
      const input = { title: "draft", type: "document" } as const;
      const first = await instance.publishArtifact({ ...input, content_text: "v1" });
      const id = first.artifact.id;
      const revision = { ...input, artifact_id: id, base_version: 1 };
      await instance.publishArtifact({
        ...revision,
        expected_current_version: 1,
        content_text: "v2",
      });
      const host = (instance as unknown as { createHost(): ShiguangHost }).createHost();
      const publish = vi.spyOn(host, "publishArtifact");
      const tool = createShiguangExtension(host).tools!.find(
        ({ name }) => name === "publish_artifact",
      )!;
      const meta = {
        ...ShiguangSessionMetaDoc.definition.initial(),
        kind: "task",
        sourceArtifactRefs: [{ artifact_id: id, version: 1 }],
      };
      const buffer = ShiguangRunBufferDoc.definition.initial();
      const api = {
        snapshot: async (doc: unknown) => (doc === ShiguangSessionMetaDoc ? meta : null),
        commit: async (write: (tx: { doc: () => unknown }) => Promise<void>) =>
          write({ doc: () => buffer }),
        now: () => 0,
      } as unknown as Parameters<typeof tool.execute>[1];
      const revise = (base_version: number, expected_current_version: number) =>
        tool.execute(
          { ...revision, base_version, expected_current_version, content_text: "v3" },
          api,
          {} as never,
        );
      expect(await revise(2, 2)).toMatchObject({
        isError: true,
        output: [{ text: expect.stringContaining("基线") }],
      });
      expect(await revise(1, 1)).toMatchObject({
        isError: true,
        output: [{ text: expect.stringContaining("已更新") }],
      });
      expect(publish).not.toHaveBeenCalled();
      meta.observedArtifactHeads = { [id]: 2 };
      await revise(1, 2);
      expect(publish).toHaveBeenCalledTimes(1);
      expect((await host.readArtifact(id, 3))?.current_revision.base_version).toBe(1);
      expect(await revise(1, 3)).toMatchObject({
        isError: true,
        output: [{ text: expect.stringContaining("禁止自动重试") }],
      });
      expect(publish).toHaveBeenCalledTimes(1);
    });
  });

  it("retains a referenced upload if the transaction acknowledgement is lost", async () => {
    await withPublisher(async (deps) => {
      const commit = deps.db.transaction.bind(deps.db);
      vi.spyOn(deps.db, "transaction").mockImplementationOnce(async (write) => {
        await commit(write);
        throw new Error("commit acknowledgement lost");
      });
      await expect(
        publishArtifact(deps, {
          title: "report",
          type: "file",
          source_machine_path: "a.bin",
        }),
      ).rejects.toThrow("commit acknowledgement lost");
      const artifacts = await deps.db.all<{ id: string }>("SELECT id FROM artifacts");
      expect(artifacts).toHaveLength(1);
      const saved = await getArtifactRevision(deps.db, artifacts[0]!.id, 1);
      const object = await bindings.MEDIA.get(saved!.revision.r2_key!);
      expect(await object?.text()).toBe("a");
      expect(deps.broadcast).not.toHaveBeenCalled();
    });
  });

  it("broadcasts after commit and leaves the snapshot intact if notification fails", async () => {
    await withPublisher(async (deps) => {
      vi.mocked(deps.broadcast).mockImplementationOnce(async ({ artifact }) => {
        const saved = await getArtifactRevision(deps.db, artifact.id, 1);
        expect(saved?.artifact).toEqual(artifact);
        throw new Error("broadcast failed");
      });
      const published = await publishArtifact(deps, {
        title: "report",
        type: "file",
        source_machine_path: "b.bin",
      });
      expect(published.isNew).toBe(true);
      expect(published.revision.version).toBe(1);
      expect(deps.broadcast).toHaveBeenCalledTimes(1);
      const artifact_id = vi.mocked(deps.broadcast).mock.calls[0]![0].artifact.id;
      const saved = await getArtifactRevision(deps.db, artifact_id, 1);
      expect(saved?.artifact).toEqual(published.artifact);
      const object = await bindings.MEDIA.get(saved!.revision.r2_key!);
      expect(await object?.text()).toBe("b");
    });
  });

  it("rejects unauthorized machine source with 403 and fails explicitly on machine checksum mismatch or R2 conflict", async () => {
    await withPublisher(async (deps) => {
      await expect(
        publishArtifact(
          { ...deps, authorizedMachineId: "mach_a", authorizedMachineRole: "primary" },
          {
            title: "forbidden",
            type: "file",
            source_machine_id: "mach_b",
            source_machine_path: "a.bin",
          },
        ),
      ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
      expect(deps.readMachine).not.toHaveBeenCalled();

      // Checksum mismatch on pulled bytes must fail before R2 write or DB commit.
      vi.mocked(deps.readMachine).mockResolvedValueOnce({
        path: "bad.bin",
        filename: "bad.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 1,
        contentBase64: btoa("a"),
        sha256: bHash, // mismatch: "a" hashes to aHash
      });
      const putSpy = vi.spyOn(deps.media, "put");
      const delSpy = vi.spyOn(deps.media, "delete");
      await expect(
        publishArtifact(deps, {
          title: "bad-hash",
          type: "file",
          source_machine_path: "bad.bin",
        }),
      ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });
      expect(putSpy).not.toHaveBeenCalled();
      expect(await deps.db.all("SELECT id FROM artifacts")).toHaveLength(0);

      // R2 conditional put conflict (returns null) must not commit DB or delete existing object.
      putSpy.mockResolvedValueOnce(null as unknown as R2Object);
      await expect(
        publishArtifact(deps, {
          title: "conflict",
          type: "file",
          source_machine_path: "a.bin",
        }),
      ).rejects.toMatchObject({ status: 409, code: "STORAGE_CONFLICT" });
      expect(delSpy).not.toHaveBeenCalled();
      expect(await deps.db.all("SELECT id FROM artifacts")).toHaveLength(0);
      expect(deps.broadcast).not.toHaveBeenCalled();
    });
  });

  it("compares inline UTF-8 text and Machine text with their original provenance", async () => {
    await withPublisher(async (deps) => {
      const first = await publishArtifact(deps, {
        title: "report",
        type: "document",
        content_text: "你好",
        taskId: "task_1",
        runId: "run_1",
      });
      const id = first.artifact.id;
      const second = await publishArtifact(deps, {
        artifact_id: id,
        base_version: 1,
        expected_current_version: 1,
        taskId: "task_1",
        title: "updated",
        type: "document",
        source_machine_id: "mach_server",
        source_machine_path: "b.md",
        mime_type: "text/plain",
        change_note: "revised",
        runId: "run_2",
      });
      expect(deps.readMachine).toHaveBeenCalledTimes(1);
      const original = await getArtifactRevision(deps.db, id, 1);
      expect(original?.revision).toEqual(first.revision);
      expect(original?.revision).toMatchObject({
        content_text: "你好",
        size_bytes: 6,
        mime_type: "text/markdown",
        r2_key: null,
        task_id: "task_1",
        run_id: "run_1",
        source_machine_path: null,
        sha256: "670d9743542cae3ea7ebe36af56bd53648b0a1126162e78d81a32934a711302e",
      });
      const detail = await getArtifactDetail(deps.db, id);
      expect(detail?.current_revision).toEqual(second.revision);
      expect(detail?.current_revision).toMatchObject({
        version: 2,
        content_text: "b",
        size_bytes: 1,
        mime_type: "text/plain",
        r2_key: null,
        task_id: "task_1",
        run_id: "run_2",
        source_machine_id: "mach_server",
        source_machine_path: "b.md",
        change_note: "revised",
        sha256: bHash,
      });
      expect(detail?.revisions.map((r) => r.id)).toEqual([second.revision.id, first.revision.id]);
      expect(deps.broadcast).toHaveBeenCalledTimes(2);
    });
  });

  it("rolls back the summary and removes only the failed upload on revision failure", async () => {
    await withPublisher(async (deps) => {
      const input = { title: "first", type: "file", source_machine_path: "a.bin" } as const;
      const first = await publishArtifact(deps, input);
      const artifact_id = first.artifact.id;
      const before = await getArtifactDetail(deps.db, artifact_id);
      // Force the second revision to fail after the parent row has been updated.
      await deps.db.exec("CREATE UNIQUE INDEX one_revision ON artifact_revisions(artifact_id)");
      await expect(
        publishArtifact(deps, {
          ...input,
          artifact_id,
          base_version: 1,
          expected_current_version: 1,
          title: "second",
          source_machine_path: "b.bin",
        }),
      ).rejects.toThrow(/UNIQUE/);
      expect(await getArtifactDetail(deps.db, artifact_id)).toEqual(before);
      expect(deps.broadcast).toHaveBeenCalledTimes(1);
      const bucket = bindings.MEDIA;
      const remaining = await bucket.list({ prefix: `artifacts/${artifact_id}/` });
      expect(remaining.objects.map((object) => object.key)).toEqual([first.revision.r2_key]);
      expect(await (await bucket.get(first.revision.r2_key!))?.text()).toBe("a");
    });
  });

  it("keeps each concurrent binary upload readable under its committed version", async () => {
    await withPublisher(async (deps) => {
      const first = await publishArtifact(deps, {
        title: "a.bin",
        type: "file",
        source_machine_path: "a.bin",
      });
      const artifact_id = first.artifact.id;
      const attempts = await Promise.allSettled(
        ["update A", "update B"].map((title) =>
          publishArtifact(deps, {
            artifact_id,
            base_version: 1,
            expected_current_version: 1,
            title,
            type: "file",
            source_machine_path: "b.bin",
          }),
        ),
      );
      const completed = attempts.filter((attempt) => attempt.status === "fulfilled");
      expect(completed).toHaveLength(1);
      expect(attempts.find((attempt) => attempt.status === "rejected")?.reason).toMatchObject({
        status: 409,
        code: "VERSION_CONFLICT",
      });
      const results = [first, completed[0]!.value];
      const uploads = await bindings.MEDIA.list({ prefix: `artifacts/${artifact_id}/` });
      expect(uploads.objects.map((object) => object.key).sort()).toEqual(
        results.map((r) => r.revision.r2_key).sort(),
      );
      const detail = await getArtifactDetail(deps.db, artifact_id);
      expect(detail?.revisions.map((r) => r.version)).toEqual([2, 1]);
      expect(new Set(results.map((r) => r.revision.r2_key)).size).toBe(2);
      expect(deps.broadcast).toHaveBeenCalledTimes(2);
      for (const [index, { artifact, revision, isNew }] of results.entries()) {
        const name = index === 0 ? "a" : "b";
        expect(isNew).toBe(revision.version === 1);
        expect(artifact.current_version).toBe(revision.version);
        expect(deps.readMachine).toHaveBeenCalledWith({
          path: `${name}.bin`,
          maxBytes: 10 * 1024 * 1024,
        });
        expect(deps.broadcast).toHaveBeenCalledWith({ type: "artifact.published", artifact });
        const saved = await getArtifactRevision(deps.db, artifact_id, revision.version);
        expect(saved?.revision).toEqual(revision);
        expect(revision).toMatchObject({
          content_text: null,
          size_bytes: 1,
          source_machine_path: `${name}.bin`,
          sha256: index === 0 ? aHash : bHash,
        });
        const object = await bindings.MEDIA.get(revision.r2_key!);
        expect(await object?.text()).toBe(name);
      }
      expect(detail?.current_revision).toEqual(results.find((r) => !r.isNew)?.revision);
      expect(results[0]!.revision.title).toBe("a.bin");
      expect(["update A", "update B"]).toContain(results[1]!.revision.title);
      expect(deps.readMachine).toHaveBeenCalledTimes(3);
    });
  });

  it("branches from a pinned snapshot, rejecting stale heads and missing bases atomically", async () => {
    await withPublisher(async ({ db, now }) => {
      const input = {
        title: "v1",
        type: "web",
        contentText: "a",
        sizeBytes: 1,
        taskId: "task_a",
      } as const;
      const first = await publishArtifactRecord(db, input, now);
      const artifactId = first.artifact.id;
      const update = {
        ...input,
        artifactId,
        baseVersion: 1,
        expectedCurrentVersion: 1,
        title: "v2",
        taskId: "task_b",
      };
      const second = await publishArtifactRecord(db, update, now + 1);
      expect(second.revision).toMatchObject({
        version: 2,
        base_version: 1,
        mime_type: "text/html",
      });
      await expect(publishArtifactRecord(db, update, now + 2)).rejects.toMatchObject({
        status: 409,
        code: "VERSION_CONFLICT",
      });
      await expect(
        publishArtifactRecord(
          db,
          { ...update, baseVersion: 3, expectedCurrentVersion: 3 },
          now + 2,
        ),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        publishArtifactRecord(db, { ...update, artifactId: "missing" }, now + 2),
      ).rejects.toMatchObject({ status: 404 });
      const third = await publishArtifactRecord(
        db,
        {
          ...update,
          title: "v3",
          expectedCurrentVersion: 2,
          taskId: null,
          type: "code",
        },
        now + 3,
      );
      expect(third.revision).toMatchObject({ version: 3, base_version: 1, task_id: null });
      expect(third.artifact.task_id).toBeNull();
      expect((await getArtifactRevision(db, artifactId, 1))?.revision).toEqual(first.revision);
      expect(await listArtifactsForTask(db, "task_a")).toMatchObject([
        { artifact_id: artifactId, title: "v1", version: 1 },
      ]);
      expect(await listArtifactsForTask(db, "task_b")).toMatchObject([
        { artifact_id: artifactId, title: "v2", version: 2 },
      ]);
    });
  });

  it("forwards baseVersion and expectedCurrentVersion through UserHub.createHost().publishArtifact and atomic 409 result", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (instance) => {
      await instance.bootstrap();
      const host = (
        instance as unknown as {
          createHost(): {
            publishArtifact(
              input: Record<string, unknown>,
            ): Promise<{ artifact: { id: string; current_version: number }; isNew: boolean }>;
          };
        }
      ).createHost();
      const v1 = await host.publishArtifact({
        title: "draft",
        type: "document",
        contentText: "hello",
      });
      expect(v1.isNew).toBe(true);
      expect(v1.artifact.current_version).toBe(1);

      const v2 = await host.publishArtifact({
        artifactId: v1.artifact.id,
        baseVersion: 1,
        expectedCurrentVersion: 1,
        title: "draft v2",
        type: "document",
        contentText: "hello world",
      });
      expect(v2.isNew).toBe(false);
      expect(v2.artifact.current_version).toBe(2);

      const stale = await instance.publishArtifactResult({
        artifact_id: v1.artifact.id,
        base_version: 1,
        expected_current_version: 1,
        title: "stale",
        type: "document",
        content_text: "nope",
      });
      expect(stale).toMatchObject({
        ok: false,
        error: "version_conflict",
        current_version: 2,
      });
    });
  });

  it("forwards authorizedMachineRole from run binding in UserHub.publishArtifact", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      await db.run(
        `INSERT INTO tasks (id, kind, title, status, source, created_at, updated_at)
         VALUES ('task_m', 'one_off', 'm', 'running', 'user_request', ?, ?)`,
        now,
        now,
      );
      await db.run(
        `INSERT INTO task_runs (id, task_id, status, trigger_source, authorized_machine_id, authorized_machine_role, started_at, updated_at)
         VALUES ('run_m', 'task_m', 'running', 'user', 'mach_home', 'primary', ?, ?)`,
        now,
        now,
      );
      vi.spyOn(
        instance as unknown as { callMachineRpc: (...args: unknown[]) => Promise<unknown> },
        "callMachineRpc",
      ).mockResolvedValueOnce({
        path: "out.txt",
        filename: "out.txt",
        mimeType: "text/plain",
        sizeBytes: 2,
        contentBase64: btoa("ok"),
        sha256: okHash,
      });
      const published = await instance.publishArtifact({
        title: "from-machine",
        type: "document",
        source_machine_id: "mach_home",
        source_machine_path: "out.txt",
        taskId: "task_m",
        runId: "run_m",
        authorizedMachineId: "mach_home",
      });
      expect(published.artifact.current_version).toBe(1);
      expect(published.revision.content_text).toBe("ok");
    });
  });

  it("filters GET /api/artifacts by category and verifies sha256 on download after source machine removal", async () => {
    const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
    const cookie = `${SESSION_COOKIE}=${token}`;
    const call = (path: string, init: RequestInit = {}) =>
      worker.fetch(
        new Request(`https://localhost${path}`, {
          ...init,
          headers: { cookie, origin: "https://localhost", ...(init.headers ?? {}) },
        }),
        bindings,
        createExecutionContext(),
      );

    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    const published = await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      await db.run(
        `INSERT OR REPLACE INTO machine_nodes (id, name, enabled, role, trust_mode, token_hash, status, created_at, updated_at)
         VALUES ('mach_rm', 'old-box', 1, 'primary', 'autonomous', 'hash_rm', 'online', ?, ?)`,
        now,
        now,
      );
      vi.spyOn(
        instance as unknown as { callMachineRpc: (...args: unknown[]) => Promise<unknown> },
        "callMachineRpc",
      ).mockResolvedValueOnce({
        path: "a.bin",
        filename: "a.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 1,
        contentBase64: btoa("a"),
        sha256: aHash,
      });
      await db.run(
        `INSERT INTO tasks (id, kind, title, status, source, created_at, updated_at)
         VALUES ('task_rm', 'one_off', 'rm', 'running', 'user_request', ?, ?)`,
        now,
        now,
      );
      await db.run(
        `INSERT INTO task_runs (id, task_id, status, trigger_source, authorized_machine_id, authorized_machine_role, started_at, updated_at)
         VALUES ('run_rm', 'task_rm', 'running', 'user', 'mach_rm', 'primary', ?, ?)`,
        now,
        now,
      );
      const bin = await instance.publishArtifact({
        title: "bin-v1",
        type: "file",
        source_machine_id: "mach_rm",
        source_machine_path: "a.bin",
        taskId: "task_rm",
        runId: "run_rm",
        authorizedMachineId: "mach_rm",
      });
      const doc = await instance.publishArtifact({
        title: "doc-v1",
        type: "document",
        content_text: "hello",
      });
      const web = await instance.publishArtifact({
        title: "web-v1",
        type: "web",
        content_text: "<h1>ok</h1>",
      });
      // Remove source machine completely.
      await db.run(`DELETE FROM machine_nodes WHERE id = 'mach_rm'`);
      return { bin, doc, web };
    });

    const webRes = await call("/api/artifacts?category=web");
    expect(webRes.status).toBe(200);
    const webList = await webRes.json<{ items: Array<{ id: string }> }>();
    expect(webList.items.map((item) => item.id)).toEqual([published.web.artifact.id]);

    const fileRes = await call("/api/artifacts?category=file");
    expect(fileRes.status).toBe(200);
    const fileList = await fileRes.json<{ items: Array<{ id: string }> }>();
    expect(fileList.items.map((item) => item.id)).toEqual([published.bin.artifact.id]);

    const okDownload = await call(
      `/api/artifacts/${published.bin.artifact.id}/versions/1/download`,
    );
    expect(okDownload.status).toBe(200);
    expect(await okDownload.text()).toBe("a");

    // Corrupt stored R2 object; download must fail explicitly instead of returning corrupt bytes.
    await bindings.MEDIA.put(published.bin.revision.r2_key!, "X");
    const badDownload = await call(
      `/api/artifacts/${published.bin.artifact.id}/versions/1/download`,
    );
    expect(badDownload.status).toBe(500);
    const errBody = await badDownload.json<{ error: { code: string } }>();
    expect(errBody.error.code).toBe("CHECKSUM_MISMATCH");

    // Corrupt inline text sha256; download must also fail explicitly.
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.run(
        `UPDATE artifact_revisions SET sha256 = ? WHERE artifact_id = ? AND version = 1`,
        bHash,
        published.doc.artifact.id,
      );
    });
    const badDocDownload = await call(
      `/api/artifacts/${published.doc.artifact.id}/versions/1/download`,
    );
    expect(badDocDownload.status).toBe(500);
    expect((await badDocDownload.json<{ error: { code: string } }>()).error.code).toBe(
      "CHECKSUM_MISMATCH",
    );
  });

  it("pins v1 across queued task start, queued steer, and task_status callback artifact_ref even after v2 is published", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      const v1 = await instance.publishArtifact({
        title: "plan",
        type: "document",
        content_text: "CONTENT_V1",
      });
      const v2 = await instance.publishArtifact({
        artifact_id: v1.artifact.id,
        base_version: 1,
        expected_current_version: 1,
        title: "plan-v2",
        type: "document",
        content_text: "CONTENT_V2",
      });
      const v1Ref = { artifact_id: v1.artifact.id, version: 1 };
      const v2Ref = { artifact_id: v2.artifact.id, version: 2 };

      const taskRow = await createTaskRow(
        db,
        {
          kind: "one_off",
          title: "pinned task",
          prompt: "review attached plan",
          status: "queued",
          source: "user_request",
          sourceArtifactRefs: [v1Ref],
        },
        now,
      );
      const runRow = await createTaskRunRow(
        db,
        {
          taskId: taskRow.id,
          sessionKind: "task",
          status: "queued",
          sourceChannel: "web",
          targetChannel: "web",
        },
        now,
      );

      // Steer queued run with invalid ref must reject and leave prior refs untouched.
      const internal = instance as unknown as {
        steerOrUpdateTask: (
          id: string,
          input: {
            message: string;
            callerChannel: "web";
            priorArtifactRefs?: Array<{ artifact_id: string; version: number }>;
          },
        ) => Promise<{ ok: boolean; mode: string }>;
        startWorkerConversation: (
          run: typeof runRow,
          task: typeof taskRow,
          options: { isScheduled: boolean; prompt: string; requestId: string },
        ) => Promise<void>;
        syncTaskParts: (taskId: string) => Promise<void>;
        harness: {
          snapshot: (
            doc: unknown,
            convId: number,
            ctx: unknown,
          ) => Promise<{ sourceArtifactRefs: unknown[] } | null>;
          conversation: (
            convId: number,
            ctx: unknown,
          ) => Promise<{
            entries: (
              opts: unknown,
              limit: number,
              cursor: undefined,
              ctx: unknown,
            ) => Promise<{
              items: Array<{
                kind: string;
                data?: { source_artifact_refs?: unknown[] };
                model?: Array<{ content?: unknown }>;
              }>;
            }>;
          } | null>;
        };
      };

      await expect(
        internal.steerOrUpdateTask(taskRow.id, {
          message: "bad ref",
          callerChannel: "web",
          priorArtifactRefs: [{ artifact_id: v1.artifact.id, version: 99 }],
        }),
      ).rejects.toMatchObject({ status: 400 });

      // Steer queued run with valid v2Ref merges onto runRow.prior_artifact_refs_json while keeping v1Ref.
      const steered = await internal.steerOrUpdateTask(taskRow.id, {
        message: "also compare v2",
        callerChannel: "web",
        priorArtifactRefs: [v2Ref],
      });
      expect(steered.ok).toBe(true);
      expect(steered.mode).toBe("updated_queued");
      const updatedRun = (await getTaskRunRow(db, runRow.id))!;
      expect(JSON.parse(updatedRun.prior_artifact_refs_json)).toEqual([v1Ref, v2Ref]);

      // Publish v3 after task was queued/steered; starting worker must load v1 & v2, never v3.
      await instance.publishArtifact({
        artifact_id: v1.artifact.id,
        base_version: 2,
        expected_current_version: 2,
        title: "plan-v3",
        type: "document",
        content_text: "CONTENT_V3",
      });

      await internal.startWorkerConversation(updatedRun, taskRow, {
        isScheduled: false,
        prompt: "review attached plan",
        requestId: "req-pinned-1",
      });
      const startedRun = (await getTaskRunRow(db, runRow.id))!;
      expect(startedRun.conversation_id).not.toBeNull();
      const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
      const meta = await internal.harness.snapshot(
        ShiguangSessionMetaDoc,
        startedRun.conversation_id!,
        BACKGROUND_CONTEXT,
      );
      expect(meta?.sourceArtifactRefs).toEqual([v1Ref, v2Ref]);
      const conv = await internal.harness.conversation(
        startedRun.conversation_id!,
        BACKGROUND_CONTEXT,
      );
      const entries = await conv!.entries(
        { order: "ascending" },
        20,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const inputEntry = entries.items.find((entry) => entry.kind === UserInputEntry.kind);
      expect(inputEntry?.data?.source_artifact_refs).toEqual([v1Ref, v2Ref]);
      const promptText = JSON.stringify(inputEntry?.model ?? []);
      expect(promptText).toContain("CONTENT_V1");
      expect(promptText).toContain("CONTENT_V2");
      expect(promptText).not.toContain("CONTENT_V3");

      // syncTaskParts must propagate only actual output artifact_ref, never prior input refs.
      await db.run(
        `INSERT INTO outbox (id, target_channel, channel, parts_json, turn_id, trigger_type, trigger_source, is_final, notified, dispatch_status, created_at)
         VALUES ('out_ts', 'chat:web', 'web', ?, 'turn_ts', 'background_task', 'test', 0, 1, 'sent', ?)`,
        JSON.stringify([
          {
            type: "task_status",
            task_id: taskRow.id,
            title: "pinned task",
            status: "running",
            summary: "running",
          },
          {
            type: "task_status",
            task_id: taskRow.id,
            run_id: "prior_run",
            title: "previous run",
            status: "done",
            summary: "prior result",
            artifact_ref: v1Ref,
          },
        ]),
        now,
      );
      await internal.syncTaskParts(taskRow.id);
      const beforeOut = await db.get<{ parts_json: string }>(
        `SELECT parts_json FROM outbox WHERE id = 'out_ts'`,
      );
      expect(JSON.parse(beforeOut!.parts_json)[0].artifact_ref).toBeUndefined();

      const output = await instance.publishArtifact({
        title: "output-v1",
        type: "document",
        content_text: "RESULT",
        taskId: taskRow.id,
        runId: runRow.id,
      });
      await internal.syncTaskParts(taskRow.id);
      const afterOut = await db.get<{ parts_json: string }>(
        `SELECT parts_json FROM outbox WHERE id = 'out_ts'`,
      );
      expect(JSON.parse(afterOut!.parts_json)[1]).toMatchObject({
        run_id: "prior_run",
        status: "done",
        summary: "prior result",
        artifact_ref: v1Ref,
      });
      expect(JSON.parse(afterOut!.parts_json)[0].artifact_ref).toEqual({
        artifact_id: output.artifact.id,
        version: 1,
      });
    });
  });
});
