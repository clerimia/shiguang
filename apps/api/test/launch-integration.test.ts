import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  artifactDetailSchema,
  bootstrapSchema,
  chatHistoryResponseSchema,
  machineInstallationSchema,
  machineRpcRequestSchema,
  notificationCategory,
  notificationFor,
  taskDetailSchema,
  type MachineRpcRequest,
} from "@shiguang/shared";
import { createShiguangExtension, type ShiguangHost } from "../src/agent/pi-extension";
import { recoverUnsubmittedMemoryImports } from "../src/durable/repos/memory-imports";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import { resolveRuntimeModel } from "../src/services/runtime-config";
import { sha256Hex } from "../src/lib/secrets";

const bindings = env as unknown as Env;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const pollUntil = async <T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 8_000,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null && value !== undefined) return value;
    await sleep(40);
  }
  throw new Error("Timed out waiting for condition");
};

const loginCookie = async (): Promise<string> => {
  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  return `${SESSION_COOKIE}=${token}`;
};

const api = (
  cookie: string,
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) => {
  const isForm = options.body instanceof FormData;
  return app.request(
    path,
    {
      method: options.method ?? "GET",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(options.body !== undefined && !isForm ? { "content-type": "application/json" } : {}),
        ...options.headers,
      },
      ...(options.body !== undefined
        ? { body: isForm ? (options.body as FormData) : JSON.stringify(options.body) }
        : {}),
    },
    bindings,
  );
};

/** Minimal valid 32x32 PNG with an injected tEXt metadata chunk. */
const makePngWithTextChunk = (): Uint8Array => {
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    // CRC ignored by header validator
    return out;
  };
  const ihdrData = new Uint8Array(13);
  const ihdrDv = new DataView(ihdrData.buffer);
  ihdrDv.setUint32(0, 32); // width
  ihdrDv.setUint32(4, 32); // height
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const textData = new TextEncoder().encode("Comment\0secret-exif");
  const ihdr = chunk("IHDR", ihdrData);
  const text = chunk("tEXt", textData);
  const idat = chunk("IDAT", new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]));
  const iend = chunk("IEND", new Uint8Array(0));
  const total = new Uint8Array(
    signature.length + ihdr.length + text.length + idat.length + iend.length,
  );
  let off = 0;
  for (const part of [signature, ihdr, text, idat, iend]) {
    total.set(part, off);
    off += part.length;
  }
  return total;
};

const connectMockMachine = async (
  cookie: string,
  role: "primary" | "server",
  hostname: string,
  capabilities = ["list", "read", "write", "exec", "stat", "read_artifact_bytes", "browser"],
) => {
  const instRes = await api(cookie, "/api/settings/capabilities/machines/installations", {
    method: "POST",
    body: { role },
  });
  expect(instRes.status).toBe(201);
  const { pairing_code } = machineInstallationSchema.parse(await instRes.json());
  const pairRes = await api("", "/api/machine/pair", {
    method: "POST",
    body: { pairing_code, hostname },
  });
  expect(pairRes.status).toBe(200);
  const { node_id, token } = (await pairRes.json()) as { node_id: string; token: string };
  const upgrade = await app.request(
    "/api/machine/ws",
    { headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" } },
    bindings,
  );
  const ws = upgrade.webSocket!;
  ws.accept();
  onTestFinished(() => ws.close());
  const calls: MachineRpcRequest[] = [];
  ws.addEventListener("message", ({ data }) => {
    const rpc = machineRpcRequestSchema.parse(JSON.parse(String(data)));
    calls.push(rpc);
    const base = { type: "rpc_response", id: rpc.id, method: rpc.method, ok: true };
    if (rpc.method === "list") {
      ws.send(JSON.stringify({ ...base, result: { path: ".", entries: [], truncated: false } }));
    } else if (rpc.method === "read") {
      ws.send(
        JSON.stringify({
          ...base,
          result: { path: rpc.params.path, content: "ok", encoding: "utf8", truncated: false },
        }),
      );
    } else if (rpc.method === "read_artifact_bytes") {
      const content = "artifact-from-" + hostname;
      const bytes = new TextEncoder().encode(content);
      void sha256Hex(bytes).then((digest) => {
        ws.send(
          JSON.stringify({
            ...base,
            result: {
              path: rpc.params.path,
              filename: "out.txt",
              mimeType: "text/plain",
              sizeBytes: bytes.byteLength,
              sha256: digest,
              contentBase64: btoa(content),
            },
          }),
        );
      });
    } else if (rpc.method === "stat") {
      ws.send(
        JSON.stringify({
          ...base,
          result: { path: ".", exists: true, kind: "dir", sizeBytes: 0, mtimeMs: 0 },
        }),
      );
    } else if (rpc.method === "browser") {
      ws.send(JSON.stringify({ ...base, result: { text: "ok" } }));
    } else {
      ws.send(JSON.stringify({ ...base, result: { ok: true } }));
    }
  });
  ws.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 2,
      hostname,
      platform: "linux",
      nodeVersion: "dev",
      workspace: "/workspace",
      capabilities,
    }),
  );
  const hub = getHub(bindings);
  await expect
    .poll(async () => (await hub.listMachineNodes()).find((n) => n.id === node_id)?.status)
    .toBe("online");
  return { node_id, calls, ws };
};

beforeEach(async () => {
  await reset();
});

describe("Architecture §7 Counterexamples + RFC-0007/0008 Integration", () => {
  it("CE#1: persists memory_import scope across restart, skips organize when model unavailable, and fails closed on missing R2 object", async () => {
    const cookie = await loginCookie();
    const hub = getHub(bindings);

    // 1. Model unverified -> import saves note & R2 object, NO task_id, exact warning.
    await api(cookie, "/api/settings/model", {
      method: "PUT",
      body: { provider: "openai", api_key: "sk-unverified-1234", model: "gpt-4o-mini" },
    });
    const unreadyForm = new FormData();
    unreadyForm.append(
      "file",
      new File(["# 笔记\n喜欢摄影"], "note.md", { type: "text/markdown" }),
    );
    unreadyForm.append("organize", "true");
    const unreadyRes = await api(cookie, "/api/memories/import", {
      method: "POST",
      body: unreadyForm,
    });
    expect(unreadyRes.status).toBe(201);
    const unreadyBody = (await unreadyRes.json()) as {
      task_id?: string;
      warning?: string;
      file: { path: string };
      r2_key: string;
    };
    expect(unreadyBody.task_id).toBeUndefined();
    expect(unreadyBody.warning).toBe("尚未接通可用模型，文件已保存，暂不自动整理");
    expect(await bindings.MEDIA.head(unreadyBody.r2_key)).not.toBeNull();

    // 2. Restore mock model (ready) and enqueue a durable memory_import run.
    await api(cookie, "/api/settings/model", {
      method: "PUT",
      body: { provider: "mock", api_key: "" },
    });
    const r2Key = `media/owner/imports/${crypto.randomUUID()}.md`;
    await bindings.MEDIA.put(r2Key, "hello", { httpMetadata: { contentType: "text/markdown" } });
    const note = await hub.importMemory({
      name: "test-missing.md",
      key: r2Key,
      folder: "life",
      text: "喜欢胶片摄影",
      warning: undefined,
    });

    // Directly test durable execution_scope + execution_context_json with missing R2 key.
    await runInDurableObject(hub, async (instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      await db.run(
        `INSERT INTO tasks (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel, effort, execution_scope, created_at, updated_at)
         VALUES ('t_imp_missing', 'one_off', '整理导入', 'organize', 'queued', 'user_request', 'web', 'web', 'web', 'medium', 'memory_import', ?, ?)`,
        now,
        now,
      );
      await db.run(
        `INSERT INTO task_runs (id, task_id, session_kind, execution_scope, execution_context_json, status, trigger_type, trigger_source, source_channel, target_channel, planned_at, started_at, updated_at)
         VALUES ('r_imp_missing', 't_imp_missing', 'task', 'memory_import', ?, 'queued', 'background_task', 'memory_import', 'web', 'web', ?, ?, ?)`,
        JSON.stringify({
          note_path: note.path,
          r2_key: r2Key,
          folder: "life",
          automatic: false,
        }),
        now,
        now,
        now,
      );
      // Simulate R2 object disappearing before DO restart dequeues the run.
      await bindings.MEDIA.delete(r2Key);
      await instance.tickScheduler();

      const runAfter = await db.get<{ status: string; conversation_id: number | null }>(
        `SELECT status, conversation_id FROM task_runs WHERE id = 'r_imp_missing'`,
      );
      expect(runAfter?.status).toBe("failed");
      expect(runAfter?.conversation_id).toBeNull();
    });
  });

  it("refuses a different import original and recovers only unsubmitted import runs", async () => {
    await loginCookie();
    const hub = getHub(bindings);
    const originalKey = `media/owner/imports/${crypto.randomUUID()}.md`;
    const otherKey = `media/owner/imports/${crypto.randomUUID()}.md`;
    await bindings.MEDIA.put(originalKey, "first");
    await bindings.MEDIA.put(otherKey, "second");
    const note = await hub.importMemory({
      name: "recovery-original.md",
      key: originalKey,
      folder: "life",
      text: "持久导入记录",
      warning: undefined,
    });
    await runInDurableObject(hub, async (instance, state) => {
      await expect(
        instance.organizeImport({
          name: "recovery-original.md",
          path: note.path,
          r2Key: otherKey,
          imageKey: null,
          automatic: true,
        }),
      ).rejects.toThrow(/不匹配/);
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      for (const [id, conversation, key] of [
        ["import_claimed", null, originalKey],
        ["import_linked", 998, otherKey],
        ["import_submitted", 999, originalKey],
      ] as const) {
        await db.run(
          `INSERT INTO tasks (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel, effort, execution_scope, created_at, updated_at)
           VALUES (?, 'one_off', '整理', 'organize', 'running', 'user_request', 'web', 'web', 'web', 'medium', 'memory_import', ?, ?)`,
          id,
          now,
          now,
        );
        await db.run(
          `INSERT INTO task_runs (id, task_id, session_kind, execution_scope, execution_context_json, status, conversation_id, trigger_type, trigger_source, source_channel, target_channel, planned_at, started_at, updated_at)
           VALUES (?, ?, 'task', 'memory_import', ?, 'running', ?, 'background_task', 'memory_import', 'web', 'web', ?, ?, ?)`,
          id,
          id,
          JSON.stringify({ note_path: note.path, r2_key: key }),
          conversation,
          now,
          now,
          now,
        );
      }
      expect(
        await recoverUnsubmittedMemoryImports(
          db,
          async (id, requestId) => id === 999 && requestId === "task-run:import_submitted",
          now,
        ),
      ).toBe(true);
      const states = () =>
        db.all<{ id: string; status: string; conversation_id: number | null }>(
          `SELECT id, status, conversation_id FROM task_runs WHERE id LIKE 'import_%' ORDER BY id`,
        );
      expect(await states()).toEqual([
        { id: "import_claimed", status: "queued", conversation_id: null },
        { id: "import_linked", status: "queued", conversation_id: null },
        { id: "import_submitted", status: "running", conversation_id: 999 },
      ]);
      await instance.tickScheduler();
      const after = await states();
      expect(after[0]?.conversation_id).not.toBeNull();
      expect(after[1]).toEqual({ id: "import_linked", status: "failed", conversation_id: null });
      expect(after[2]).toEqual({ id: "import_submitted", status: "running", conversation_id: 999 });
      const checkImportSource = instance["createHost"]().checkImportSource!;
      const resumed = {
        runId: "import_submitted",
        conversationId: 999,
        path: note.path,
        imageKey: null,
      };
      await expect(checkImportSource(resumed)).resolves.toBeUndefined();
      await expect(checkImportSource({ ...resumed, imageKey: otherKey })).rejects.toThrow(/不匹配/);
      await bindings.MEDIA.delete(originalKey);
      await expect(checkImportSource(resumed)).rejects.toThrow(/原件对象不存在/);
    });
  });

  it("CE#2: blocks unauthorized Server B across machine RPCs, publishArtifact, and demoted Home", async () => {
    const cookie = await loginCookie();
    const hub = getHub(bindings);
    const serverA = await connectMockMachine(cookie, "server", "srv-a");
    const serverB = await connectMockMachine(cookie, "server", "srv-b");

    // 1. Direct UserHub.publishArtifact with frozen machineScope refuses B without sending RPC.
    await runInDurableObject(hub, async (instance) => {
      await expect(
        instance.publishArtifact({
          title: "stolen",
          type: "document",
          source_machine_id: serverB.node_id,
          source_machine_path: "secret.txt",
          machineScope: { homeId: null, authorizedMachineIds: [serverA.node_id] },
        }),
      ).rejects.toThrow(/未授权操作设备/);
    });
    expect(serverB.calls).toEqual([]);

    // 2. Task authorized only for A: model attempts list/read/publish against B -> zero RPCs to B.
    const directive = {
      tools: [
        { tool: "machine_list", args: { node_id: serverB.node_id } },
        { tool: "machine_read", args: { node_id: serverB.node_id, path: "secret.txt" } },
        {
          tool: "publish_artifact",
          args: {
            title: "from-b",
            type: "document",
            source_machine_id: serverB.node_id,
            source_machine_path: "secret.txt",
          },
        },
        { tool: "machine_list", args: { node_id: serverA.node_id } },
      ],
      report: { kind: "success", summary: "done", user_facing_message: "ok" },
    };
    const taskRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: {
        kind: "one_off",
        title: "仅限服务器 A",
        authorized_machine_ids: [serverA.node_id],
        prompt: `[mock]${JSON.stringify(directive)}`,
      },
    });
    expect(taskRes.status).toBe(201);
    const { id: taskId } = (await taskRes.json()) as { id: string };
    await pollUntil(async () => {
      const detail = taskDetailSchema.parse(
        await (await api(cookie, `/api/tasks/${taskId}`)).json(),
      );
      return detail.task.status === "done" ? detail : null;
    });
    expect(serverB.calls).toEqual([]);
    expect(serverA.calls.map((c) => c.method)).toEqual(["list"]);

    // 3. Home demotion revokes implicit Home authorization for already-frozen scope.
    await hub.patchMachineNode(serverA.node_id, { role: "primary" });
    await expect(
      hub.publishArtifact({
        title: "after-demotion",
        type: "document",
        source_machine_id: serverA.node_id,
        source_machine_path: "a.txt",
        machineScope: { homeId: serverA.node_id, authorizedMachineIds: [] },
      }),
    ).resolves.toBeDefined();
    await hub.patchMachineNode(serverB.node_id, { role: "primary" }); // demotes A to server
    const aCallsBefore = serverA.calls.length;
    await runInDurableObject(hub, async (instance) => {
      await expect(
        instance.publishArtifact({
          title: "after-demotion-blocked",
          type: "document",
          source_machine_id: serverA.node_id,
          source_machine_path: "a.txt",
          machineScope: { homeId: serverA.node_id, authorizedMachineIds: [] },
        }),
      ).rejects.toThrow(/未授权操作设备/);
    });
    expect(serverA.calls).toHaveLength(aCallsBefore);
  }, 15_000);

  it("CE#3: rejects stale share POST after revoke and enforces owner Cookie + same-origin", async () => {
    const cookie = await loginCookie();
    const createArt = await api(cookie, "/api/artifacts", {
      method: "POST",
      body: { title: "互动页", type: "web", content_text: "<h1>v1</h1>" },
    });
    expect(createArt.status).toBe(201);
    const { artifact } = (await createArt.json()) as { artifact: { id: string } };

    // Cross-site Origin rejected.
    const csrfRes = await api(cookie, `/api/artifacts/${artifact.id}/share`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: { version: 1, expected_share_epoch: 0 },
    });
    expect(csrfRes.status).toBe(403);

    // Create share (epoch 0 -> 1)
    const shareRes = await api(cookie, `/api/artifacts/${artifact.id}/share`, {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: { version: 1, expected_share_epoch: 0 },
    });
    expect(shareRes.status).toBe(201);
    const created = (await shareRes.json()) as {
      share_epoch: number;
      share: { binding_id: string };
      share_path: string;
    };
    expect(created.share_epoch).toBe(1);

    // Anonymous read succeeds.
    const pubOk = await app.request(created.share_path, {}, bindings);
    expect(pubOk.status).toBe(200);
    expect(pubOk.headers.get("cache-control")).toBe("private, no-store");

    // Revoke (epoch 1 -> 2)
    const delRes = await api(cookie, `/api/artifacts/${artifact.id}/share`, {
      method: "DELETE",
      headers: { Origin: "http://localhost", "If-Match": created.share.binding_id },
    });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()) as { share_epoch: number }).toMatchObject({ share_epoch: 2 });

    // Stale delayed POST with epoch 0 MUST fail with 409 and NOT resurrect the link.
    const stalePost = await api(cookie, `/api/artifacts/${artifact.id}/share`, {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: { version: 1, expected_share_epoch: 0 },
    });
    expect(stalePost.status).toBe(409);
    const pubAfter = await app.request(created.share_path, {}, bindings);
    expect(pubAfter.status).toBe(404);
  });

  it("CE#4: keeps exact versioned artifact refs, freezes observed heads, and separates outputs from inputs", async () => {
    const cookie = await loginCookie();
    const hub = getHub(bindings);

    // Publish v1 and v2 with different titles & types.
    const v1 = (await (
      await api(cookie, "/api/artifacts", {
        method: "POST",
        body: { title: "初稿标题", type: "document", content_text: "V1_UNIQUE_TEXT" },
      })
    ).json()) as { artifact: { id: string } };
    const artId = v1.artifact.id;

    // 1. Create a task referencing v1 while head is still v1 (freezing observed_heads[artId] = 1).
    const taskRes = await api(cookie, "/api/tasks", {
      method: "POST",
      body: {
        kind: "one_off",
        title: "续改初稿",
        prompt: `[mock]${JSON.stringify({
          steps: [],
          report: { kind: "success", summary: "ok", user_facing_message: "ok" },
        })}`,
        source_artifact_refs: [{ artifact_id: artId, version: 1 }],
      },
    });
    expect(taskRes.status).toBe(201);
    const createdTask = (await taskRes.json()) as { id: string; latest_run_id: string };

    // Verify taskDetail.artifacts does NOT include input refs.
    const detail = taskDetailSchema.parse(
      await (await api(cookie, `/api/tasks/${createdTask.id}`)).json(),
    );
    expect(detail.artifacts).toEqual([]);

    // Publish v2 now.
    const v2Res = await api(cookie, "/api/artifacts", {
      method: "POST",
      body: {
        artifact_id: artId,
        base_version: 1,
        expected_current_version: 1,
        title: "二稿网页",
        type: "web",
        content_text: "<h1>V2_UNIQUE_TEXT</h1>",
      },
    });
    expect(v2Res.status).toBe(200);

    // 2. Sending chat referencing v1 keeps exact ref & fails on invalid ref (never silently filtered).
    const badSend = await api(cookie, "/api/chat/send", {
      method: "POST",
      body: {
        text: "请看",
        artifact_refs: [{ artifact_id: artId, version: 99 }],
      },
    });
    expect(badSend.status).toBe(404);

    const goodSend = await api(cookie, "/api/chat/send", {
      method: "POST",
      body: {
        text: "结合初稿回答",
        artifact_refs: [
          { artifact_id: artId, version: 1 },
          { artifact_id: artId, version: 1 },
        ],
      },
    });
    expect(goodSend.status).toBe(202);
    const history = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history")).json(),
    );
    expect(history.user_messages.at(-1)?.referenced_artifact_refs).toEqual([
      { artifact_id: artId, version: 1 },
    ]);

    // 3. Frozen expected head v1 cannot overwrite v2 (409), while explicit expected head v2 creates v3 based on v1.
    await runInDurableObject(hub, async (instance) => {
      await expect(
        instance.publishArtifact({
          artifact_id: artId,
          base_version: 1,
          expected_current_version: 1,
          title: "stale-overwrite",
          type: "document",
          content_text: "BAD",
        }),
      ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    });

    // Confirm frozen observed_heads recorded v1 in SQLite task_runs.
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const runRow = await db.get<{ execution_context_json: string }>(
        `SELECT execution_context_json FROM task_runs WHERE id = ?`,
        createdTask.latest_run_id,
      );
      expect(JSON.parse(runRow!.execution_context_json)).toMatchObject({
        source_artifact_refs: [{ artifact_id: artId, version: 1 }],
        observed_heads: { [artId]: 1 },
      });
    });

    // Verify expected_sha256 mismatch on read_artifact tool.
    const ext = createShiguangExtension({
      readArtifact: (id: string, ver?: number, expected?: string) =>
        hub.getArtifactVersion(id, ver ?? 1, expected),
    } as unknown as ShiguangHost);
    const readTool = ext.tools!.find((t) => t.name === "read_artifact")!;
    const badSha = await readTool.execute(
      { artifact_id: artId, version: 1, expected_sha256: "0".repeat(64) },
      {} as never,
      {} as never,
    );
    expect(badSha).toMatchObject({ isError: true });

    const v3 = await hub.publishArtifact({
      artifact_id: artId,
      base_version: 1,
      expected_current_version: 2,
      title: "三稿基于一稿",
      type: "document",
      content_text: "V3",
      taskId: createdTask.id,
      runId: createdTask.latest_run_id,
    });
    expect(v3.revision.version).toBe(3);
    expect(v3.revision.base_version).toBe(1);
    const afterDetail = artifactDetailSchema.parse(
      await (await api(cookie, `/api/artifacts/${artId}`)).json(),
    );
    expect(afterDetail.artifact.current_version).toBe(3);
  });

  it("CE#5: blocks inference cleanly with 503 when unverified, keeps Moments/approvals working, and leaves zero backlog across cycles", async () => {
    const cookie = await loginCookie();
    const hub = getHub(bindings);

    // Put instance into unverified (manual_fix) state.
    await api(cookie, "/api/settings/model", {
      method: "PUT",
      body: { provider: "openai", api_key: "sk-unverified-1234", model: "gpt-4o-mini" },
    });

    // All inference endpoints fail with 503 MODEL_UNAVAILABLE + reason, and leave ZERO bot error messages.
    const chatRes = await api(cookie, "/api/chat/send", {
      method: "POST",
      body: { text: "你好" },
    });
    expect(chatRes.status).toBe(503);
    expect(await chatRes.json()).toMatchObject({
      error: { code: "MODEL_UNAVAILABLE", reason: "not_configured" },
    });
    expect(
      (
        await api(cookie, "/api/tasks", {
          method: "POST",
          body: { kind: "one_off", title: "t", prompt: "p" },
        })
      ).status,
    ).toBe(503);
    expect(
      (await api(cookie, "/api/briefings/generate", { method: "POST", body: {} })).status,
    ).toBe(503);
    expect((await api(cookie, "/api/diaries/generate", { method: "POST", body: {} })).status).toBe(
      503,
    );
    expect(
      chatHistoryResponseSchema.parse(await (await api(cookie, "/api/chat/history")).json())
        .messages,
    ).toEqual([]);

    // Moments still work cleanly.
    expect(
      (await api(cookie, "/api/moments", { method: "POST", body: { content: "模型离线也能记录" } }))
        .status,
    ).toBe(201);

    // Insert an expired approval & a soft-deleted artifact past GC window + advance triggers across cycles.
    await runInDurableObject(hub, async (instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      await db.run(
        `INSERT INTO approvals (id, session_id, tool_name, tool_call_id, action_summary, risk_level, status, expires_at, created_at)
         VALUES ('ap_exp', 'main', 'mcp_call', 'c1', 'test', 'high', 'pending', ?, ?)`,
        now - 1000,
        now - 50_000,
      );
      await db.run(
        `INSERT INTO tasks (id, kind, title, prompt, status, source, source_channel, origin_channel, target_channel, effort, schedule_status, crons_json, timezone, created_at, updated_at)
         VALUES ('rtn_no_backlog', 'routine', '巡检', 'p', 'scheduled', 'routine_schedule', 'web', 'web', 'web', 'medium', 'active', '["0 * * * *"]', 'UTC', ?, ?)`,
        now,
        now,
      );
      await db.run(
        `INSERT INTO task_triggers (id, task_id, trigger_kind, cron_expr, timezone, enabled, next_fire_at, created_at, updated_at)
         VALUES ('trg_no_backlog', 'rtn_no_backlog', 'cron', '0 * * * *', 'UTC', 1, ?, ?, ?)`,
        now - 60_000,
        now,
        now,
      );
      const artKey = "artifacts/art_gc/blob1";
      await bindings.MEDIA.put(artKey, "gc-me");
      await db.run(
        `INSERT INTO artifacts (id, title, type, mime_type, current_version, size_bytes, deleted_at, created_at, updated_at)
         VALUES ('art_gc', 'old', 'file', 'application/octet-stream', 1, 5, ?, ?, ?)`,
        now - 20 * 60_000,
        now - 25 * 60_000,
        now - 20 * 60_000,
      );
      await db.run(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, r2_key, size_bytes, created_at)
         VALUES ('arev_gc', 'art_gc', 1, 'old', 'file', 'application/octet-stream', ?, 5, ?)`,
        artKey,
        now - 25 * 60_000,
      );

      await instance.alarm();

      expect(
        (await db.get<{ status: string }>(`SELECT status FROM approvals WHERE id = 'ap_exp'`))
          ?.status,
      ).toBe("expired");
      expect(await bindings.MEDIA.head(artKey)).toBeNull();
      const runs = await db.all<{ status: string; skip_reason: string }>(
        `SELECT status, skip_reason FROM task_runs WHERE task_id = 'rtn_no_backlog'`,
      );
      expect(runs).toEqual([{ status: "skipped", skip_reason: "not_configured" }]);
      const queued = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM task_runs WHERE status = 'queued'`,
      );
      expect(Number(queued?.c)).toBe(0);
    });
  });

  it("RFC-0007: enforces SOUL ownership, avatar upload, onboarding concurrency/conflict, single-shot welcome, and briefing notification dedupe", async () => {
    const cookie = await loginCookie();
    const hub = getHub(bindings);

    // 1. Empty DB is pending; importing memory does NOT change onboarding_status.
    const boot0 = bootstrapSchema.parse(await (await api(cookie, "/api/bootstrap")).json());
    expect(boot0.onboarding_status).toBe("pending");
    expect(boot0.needs_onboarding).toBe(true);

    const impForm = new FormData();
    impForm.append("file", new File(["提前导入的内容"], "early.md", { type: "text/markdown" }));
    impForm.append("organize", "false");
    expect(
      (await api(cookie, "/api/memories/import", { method: "POST", body: impForm })).status,
    ).toBe(201);
    const bootAfterImport = bootstrapSchema.parse(
      await (await api(cookie, "/api/bootstrap")).json(),
    );
    expect(bootAfterImport.onboarding_status).toBe("pending");

    // 2. SOUL.md rejected on /api/memories/file (403) and accepted on /api/settings/soul.
    const soulFile = (await (await api(cookie, "/api/settings/soul")).json()) as {
      version: number;
    };
    const forbiddenSoul = await api(cookie, "/api/memories/file", {
      method: "PUT",
      body: { path: "SOUL.md", content_md: "# hacked", expected_version: soulFile.version },
    });
    expect(forbiddenSoul.status).toBe(403);
    const okSoul = await api(cookie, "/api/settings/soul", {
      method: "PUT",
      body: { content_md: "# SOUL\n新版本", expected_version: soulFile.version },
    });
    expect(okSoul.status).toBe(200);

    // 3. Avatar upload accepts real PNG (strips tEXt metadata) and rejects non-image.
    const avForm = new FormData();
    const pngBytes = makePngWithTextChunk();
    avForm.append("file", new File([pngBytes], "me.png", { type: "image/png" }));
    const avRes = await api(cookie, "/api/settings/avatar", {
      method: "POST",
      headers: { Origin: "http://localhost" },
      body: avForm,
    });
    expect(avRes.status).toBe(201);
    const uploaded = (await avRes.json()) as { id: string; avatar_url: string };
    expect(uploaded.avatar_url).toMatch(/^\/api\/media\/avatars\/owner\//);
    const storedKey = uploaded.avatar_url.replace("/api/media/", "");
    const storedBytes = new Uint8Array(await (await bindings.MEDIA.get(storedKey))!.arrayBuffer());
    expect(new TextDecoder().decode(storedBytes)).not.toContain("secret-exif");

    const badAvForm = new FormData();
    badAvForm.append("file", new File(["<svg/>"], "bad.svg", { type: "image/svg+xml" }));
    expect(
      (
        await api(cookie, "/api/settings/avatar", {
          method: "POST",
          headers: { Origin: "http://localhost" },
          body: badAvForm,
        })
      ).status,
    ).toBe(400);

    // 4. Stale expected_version on PROFILE.md rolls back entire onboarding tx (409 + file).
    const conflictRes = await api(cookie, "/api/onboarding/complete", {
      method: "POST",
      body: {
        action: "complete",
        user_display_name: "林深",
        bot_name: "小光",
        avatar: { kind: "upload", id: uploaded.id },
        profile: {
          mode: "initialize",
          expected_version: 99,
          content_md: "# 我对你的了解\n\n## 自我介绍\n你好\n\n## 明确兴趣\n- 摄影\n\n## Bot 观察\n",
        },
      },
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as {
      error: { code: string };
      file?: { path: string };
    };
    expect(conflictBody.error.code).toBe("VERSION_CONFLICT");
    expect(conflictBody.file?.path).toBe("PROFILE.md");
    expect((await hub.bootstrap()).onboarding_status).toBe("pending");

    // 5. Concurrent complete + skip transitions exactly once without overwriting winner.
    const [r1, r2] = await Promise.all([
      api(cookie, "/api/onboarding/complete", {
        method: "POST",
        body: {
          action: "complete",
          user_display_name: "林深",
          bot_name: "晨光",
          avatar: { kind: "upload", id: uploaded.id },
          profile: {
            mode: "initialize",
            expected_version: 1,
            content_md:
              "# 我对你的了解\n\n## 自我介绍\n你好\n\n## 明确兴趣\n- 摄影\n\n## Bot 观察\n",
          },
        },
      }),
      api(cookie, "/api/onboarding/complete", {
        method: "POST",
        body: { action: "skip" },
      }),
    ]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const finalBoot = await hub.bootstrap();
    expect(["completed", "skipped"]).toContain(finalBoot.onboarding_status);

    // Wait briefly and verify at most 1 welcome message (and zero if skipped).
    await sleep(150);
    const hist = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history")).json(),
    );
    const welcomes = hist.messages.filter((m) => m.lineage.trigger_source === "onboarding");
    expect(welcomes.length).toBeLessThanOrEqual(1);
    if (finalBoot.onboarding_status === "skipped") {
      expect(welcomes).toHaveLength(0);
    }

    // 6. Scheduled briefing updates daily_briefings without writing chat outbox and dedupes notification claims.
    await runInDurableObject(hub, async (instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();
      await db.run(
        `UPDATE task_triggers SET next_fire_at = ? WHERE task_id = 'sys_morning_briefing'`,
        now - 1000,
      );
      await instance.tickScheduler();
      const claims1 = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM briefing_notification_claims`,
      );
      expect(Number(claims1?.c)).toBe(1);
      // Duplicate manual trigger for same day/period stays silent and never creates chat outbox cards.
      await instance.generateBriefing(undefined, "morning");
      const claims2 = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM briefing_notification_claims`,
      );
      expect(Number(claims2?.c)).toBe(1);
      const briefingCards = await db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM outbox WHERE parts_json LIKE '%"type":"briefing"%'`,
      );
      expect(Number(briefingCards?.c)).toBe(0);
    });
    // Also ensure sha256Hex import is checked cleanly
    expect(await sha256Hex("ok")).toHaveLength(64);
  });

  it("RFC-0007: onboarding:welcome is visible in chat history yet never classified for foreground or push notification", async () => {
    const cookie = await loginCookie();
    const hub = getHub(bindings);
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const [bot, profile, soul, model] = await Promise.all([
        instance.readBot(),
        instance.memoryFile("PROFILE.md"),
        instance.memoryFile("SOUL.md"),
        resolveRuntimeModel(new DurableObjectSqliteDatabase(state.storage), bindings),
      ]);
      const welcome = instance as unknown as {
        runOnboardingWelcomeOnce(snapshot: {
          botName: string;
          botUpdatedAt: string;
          ownerName: string;
          profileVersion: number;
          profileMd: string;
          soulVersion: number;
          soulMd: string;
          modelFingerprint: string;
        }): Promise<void>;
      };
      const snapshot = {
        botName: bot.name,
        botUpdatedAt: bot.updated_at,
        ownerName: "林夏",
        profileVersion: profile?.version ?? 0,
        profileMd: profile?.content_md ?? "",
        soulVersion: soul?.version ?? 0,
        soulMd: soul?.content_md ?? "",
      };
      await welcome.runOnboardingWelcomeOnce({ ...snapshot, modelFingerprint: "stale" });
      const db = new DurableObjectSqliteDatabase(state.storage);
      expect(
        await db.get("SELECT id FROM outbox WHERE run_answer_id = 'onboarding:welcome'"),
      ).toBeUndefined();
      await welcome.runOnboardingWelcomeOnce({ ...snapshot, modelFingerprint: model.fingerprint });
    });

    const history = chatHistoryResponseSchema.parse(
      await (await api(cookie, "/api/chat/history")).json(),
    );
    const welcome = history.messages.find((m) => m.lineage.trigger_source === "onboarding");
    expect(welcome).toBeDefined();
    expect(welcome?.notified).toBe(true);
    expect(notificationCategory(welcome!)).toBeNull();
    expect(
      notificationFor(welcome!, {
        enabled: true,
        categories: { approval: true, proactive: true, briefing: true },
      }),
    ).toBeNull();
    // Idempotent: a second claim never duplicates the welcome.
    expect(history.messages.filter((m) => m.lineage.trigger_source === "onboarding")).toHaveLength(
      1,
    );
  });
});
