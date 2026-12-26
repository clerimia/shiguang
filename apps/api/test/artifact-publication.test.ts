import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { publishArtifact } from "../src/durable/artifact-publication";
import { getArtifactDetail, getArtifactRevision } from "../src/durable/repos/artifacts";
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
      const artifact_id = crypto.randomUUID();
      const commit = deps.db.transaction.bind(deps.db);
      vi.spyOn(deps.db, "transaction").mockImplementationOnce(async (write) => {
        await commit(write);
        throw new Error("commit acknowledgement lost");
      });
      await expect(
        publishArtifact(deps, {
          artifact_id,
          title: "report",
          type: "file",
          source_machine_path: "a.bin",
        }),
      ).rejects.toThrow("commit acknowledgement lost");
      const saved = await getArtifactRevision(deps.db, artifact_id, 1);
      const object = await bindings.MEDIA.get(saved!.revision.r2_key!);
      expect(await object?.text()).toBe("a");
      expect(deps.broadcast).not.toHaveBeenCalled();
    });
  });

  it("broadcasts after commit and leaves the snapshot intact if notification fails", async () => {
    await withPublisher(async (deps) => {
      const artifact_id = crypto.randomUUID();
      vi.mocked(deps.broadcast).mockImplementationOnce(async ({ artifact }) => {
        const saved = await getArtifactRevision(deps.db, artifact_id, 1);
        expect(saved?.artifact).toEqual(artifact);
        throw new Error("broadcast failed");
      });
      await expect(
        publishArtifact(deps, {
          artifact_id,
          title: "report",
          type: "file",
          source_machine_path: "b.bin",
        }),
      ).rejects.toThrow("broadcast failed");
      expect(deps.broadcast).toHaveBeenCalledTimes(1);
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
      const artifact_id = crypto.randomUUID();
      const results = await Promise.all(
        ["a.bin", "b.bin"].map((path) =>
          publishArtifact(deps, {
            artifact_id,
            title: path,
            type: "file",
            source_machine_path: path,
          }),
        ),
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
    });
  });
});
