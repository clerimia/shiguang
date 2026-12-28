import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createShiguangExtension, ShiguangSessionMetaDoc } from "../src/agent/pi-extension";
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
  it("enforces the task tool's frozen head before publication without pinning the base to that head", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.newUniqueId());
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const input = { title: "Synthetic", type: "document" } as const;
      const first = await instance.publishArtifact({ ...input, content_text: "v1" });
      const id = first.artifact.id;
      const revision = { ...input, artifact_id: id, base_version: 1 };
      const meta = {
        ...ShiguangSessionMetaDoc.definition.initial(),
        kind: "task",
        taskId: "task_synthetic",
        runId: "run_queued",
        sourceArtifactRefs: [{ artifact_id: id, version: 1 }],
        observedArtifactHeads: { [id]: 1 },
      };
      await instance.publishArtifact({
        ...revision,
        expected_current_version: 1,
        content_text: "v2",
      });

      const host = instance["createHost"]();
      const publish = vi.spyOn(host, "publishArtifact");
      const machineNodes = vi.spyOn(host, "machineNodes");
      const tool = createShiguangExtension(host).tools!.find(
        ({ name }) => name === "publish_artifact",
      )!;
      const buffer = { runKey: "0", parts: [] };
      const api = {
        snapshot: async (doc: unknown) => (doc === ShiguangSessionMetaDoc ? meta : null),
        commit: vi.fn(async (write: (tx: { doc: () => unknown }) => Promise<void>) =>
          write({ doc: () => buffer }),
        ),
        now: () => 0,
      } as unknown as Parameters<typeof tool.execute>[1];

      // Refreshing the model-supplied expected version is not allowed, even when it matches the live head.
      const changed = await tool.execute(
        {
          ...revision,
          type: "file",
          expected_current_version: 2,
          source_machine_path: "draft.bin",
        },
        api,
        {} as never,
      );
      expect(changed).toMatchObject({
        isError: true,
        output: [{ text: expect.stringContaining("v1") }],
      });
      expect(machineNodes).not.toHaveBeenCalled();
      expect(
        await tool.execute(
          { ...revision, expected_current_version: 2, content_text: "silently refreshed" },
          api,
          {} as never,
        ),
      ).toMatchObject({ isError: true });
      expect(publish).not.toHaveBeenCalled();

      const stale = await tool.execute(
        { ...revision, expected_current_version: 1, content_text: "stale" },
        api,
        {} as never,
      );
      expect(stale).toMatchObject({
        isError: true,
        output: [{ text: expect.stringContaining("v2") }],
      });
      expect(api.commit).not.toHaveBeenCalled();

      // A new run that observed v2 may branch from the older, referenced v1.
      meta.observedArtifactHeads = { [id]: 2 };
      meta.runId = "run_fresh";
      publish.mockClear();
      expect(
        await tool.execute(
          { ...revision, base_version: 2, expected_current_version: 2, content_text: "wrong base" },
          api,
          {} as never,
        ),
      ).toMatchObject({ isError: true, output: [{ text: expect.stringContaining("基线") }] });
      expect(publish).not.toHaveBeenCalled();
      const branched = await tool.execute(
        { ...revision, expected_current_version: 2, content_text: "based on v1" },
        api,
        {} as never,
      );
      expect(branched.isError).toBeUndefined();
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ baseVersion: 1, expectedCurrentVersion: 2 }),
      );
      expect(buffer).toMatchObject({ publishedArtifactRefs: [{ artifact_id: id, version: 3 }] });
      const db = new DurableObjectSqliteDatabase(state.storage);
      expect((await getArtifactRevision(db, id, 3))?.revision).toMatchObject({
        base_version: 1,
        task_id: meta.taskId,
        run_id: meta.runId,
      });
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
      const createdId = (await deps.db.get<{ id: string }>(`SELECT id FROM artifacts`))!.id;
      const saved = await getArtifactRevision(deps.db, createdId, 1);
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
      expect(deps.broadcast).toHaveBeenCalledTimes(1);
      const saved = await getArtifactRevision(deps.db, published.artifact.id, 1);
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
        title: "report",
        type: "document",
        base_version: null,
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
        title: "updated",
        type: "document",
        base_version: 1,
        content_text: "b",
        size_bytes: 1,
        mime_type: "text/plain",
        r2_key: null,
        task_id: null,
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

  it("allows exactly one concurrent revision with the same expected head and cleans up the loser upload", async () => {
    await withPublisher(async (deps) => {
      const first = await publishArtifact(deps, {
        title: "v1",
        type: "file",
        source_machine_path: "a.bin",
      });
      const artifact_id = first.artifact.id;
      const settled = await Promise.allSettled(
        ["a.bin", "b.bin"].map((path) =>
          publishArtifact(deps, {
            artifact_id,
            base_version: 1,
            expected_current_version: 1,
            title: path,
            type: "file",
            source_machine_path: path,
          }),
        ),
      );
      const winners = settled.filter((r) => r.status === "fulfilled");
      const losers = settled.filter((r) => r.status === "rejected");
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect((losers[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: "VERSION_CONFLICT",
      });
      const detail = await getArtifactDetail(deps.db, artifact_id);
      expect(detail?.revisions.map((r) => r.version)).toEqual([2, 1]);
      expect(deps.broadcast).toHaveBeenCalledTimes(2);
      const remaining = await bindings.MEDIA.list({ prefix: `artifacts/${artifact_id}/` });
      expect(remaining.objects).toHaveLength(2);
    });
  });
});
