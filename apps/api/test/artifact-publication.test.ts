import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { publishArtifact } from "../src/durable/artifact-publication";
import {
  getArtifactDetail,
  getArtifactRevision,
  listArtifactsForTask,
  publishArtifactRecord,
} from "../src/durable/repos/artifacts";
import type { Env } from "../src/env";

const bindings = env as unknown as Env;
const aHash = "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb";
const bHash = "3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d";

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
      await expect(
        publishArtifact(deps, {
          title: "report",
          type: "file",
          source_machine_path: "b.bin",
        }),
      ).rejects.toThrow("broadcast failed");
      expect(deps.broadcast).toHaveBeenCalledTimes(1);
      const artifact_id = vi.mocked(deps.broadcast).mock.calls[0]![0].artifact.id;
      const saved = await getArtifactRevision(deps.db, artifact_id, 1);
      const object = await bindings.MEDIA.get(saved!.revision.r2_key!);
      expect(await object?.text()).toBe("b");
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
      const host = (instance as unknown as { createHost(): { publishArtifact(input: Record<string, unknown>): Promise<{ artifact: { id: string; current_version: number }; isNew: boolean }> } }).createHost();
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
        sha256: aHash,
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
});
