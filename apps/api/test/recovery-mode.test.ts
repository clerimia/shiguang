import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createExecutionContext, env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createArtifactShareResponseSchema,
  machineInstallationSchema,
  machineRpcRequestSchema,
  type MachineRpcRequest,
} from "@shiguang/shared";
import {
  isEnvMaintenanceMode,
  isEnvRecoveryMode,
  reconcileRecoverySnapshot,
  unfreezeRecoveryMode,
} from "../src/durable/recovery-mode";
import type { Env } from "../src/env";
import worker from "../src/index";
import { encryptSecret } from "../src/lib/secrets";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import { UserHub } from "../src/durable/user-hub";
import { getConfigRow, setConfig } from "../src/durable/repos/settings";
import {
  getOutboundDelivery,
  markOutboxSent,
  updateApprovalPart,
  updateBrowserHandoffPart,
  upsertOutboundDeliveryState,
} from "../src/durable/repos/outbox";

const recoveryPorts = {
  getConfigRow,
  setConfig,
  getOutboundDelivery,
  markOutboxSent,
  updateApprovalPart,
  updateBrowserHandoffPart,
  upsertOutboundDeliveryState,
};
const bindings = env as unknown as Env;
const origin = "https://localhost";

const makeOwner = async (targetEnv: Env = bindings) => {
  const token = await issueSessionToken(bindings.SESSION_SECRET!, 1);
  const cookie = `${SESSION_COOKIE}=${token}`;
  const api = (path: string, method = "GET", body?: unknown, extraHeaders: HeadersInit = {}) =>
    worker.fetch(
      new Request(origin + path, {
        method,
        headers: {
          cookie,
          origin,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      targetEnv,
      createExecutionContext(),
    );
  return { api, cookie };
};

beforeEach(async () => {
  await reset();
});

describe("Recovery Mode and disaster recovery drill (#32)", () => {
  it("登出后拒绝旧会话访问恢复状态，并在普通 Web 连接收发时校验版本", async () => {
    const { api } = await makeOwner();
    const upgrade = await api("/ws", "GET", undefined, { Upgrade: "websocket" });
    expect(upgrade.status).toBe(101);
    const socket = upgrade.webSocket!;
    socket.accept();
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (event) => resolve(event.code), { once: true });
    });
    try {
      expect((await api("/api/auth/logout", "POST")).status).toBe(200);
      expect((await api("/api/settings/security/recovery")).status).toBe(401);
      // 原始 ping 由 DO 自动应答，JSON 帧才进入会话版本校验。
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
      expect(await closed).toBe(4003);
    } finally {
      socket.close();
    }
  });

  it("freezes writes, scheduler, approval execution, public shares, outbound delivery, and machine RPCs via out-of-snapshot RECOVERY_MODE across restarts and alarms", async () => {
    expect(isEnvMaintenanceMode({ ...bindings, MAINTENANCE_MODE: "true" })).toBe(true);
    expect(isEnvRecoveryMode({ ...bindings, RECOVERY_MODE: "true" })).toBe(true);

    const shareEnabled: Env = { ...bindings, PUBLIC_SHARE_ENABLED: "true" };
    const recoveryEnv: Env = {
      ...bindings,
      PUBLIC_SHARE_ENABLED: "true",
      RECOVERY_MODE: "true",
    };

    const { api } = await makeOwner(shareEnabled);
    // Seed an artifact + active share + moment while normal.
    const pub = await api("/api/artifacts", "POST", {
      title: "公开文档",
      type: "document",
      content_text: "hello",
    });
    expect(pub.status).toBe(201);
    const { artifact } = (await pub.json()) as { artifact: { id: string } };
    const share = createArtifactShareResponseSchema.parse(
      await (
        await api(`/api/artifacts/${artifact.id}/share`, "POST", {
          version: 1,
          expected_share_epoch: 0,
        })
      ).json(),
    );

    const anonBefore = await worker.fetch(
      new Request(origin + share.url),
      shareEnabled,
      createExecutionContext(),
    );
    expect(anonBefore.status).toBe(200);

    // Out-of-snapshot RECOVERY_MODE blocks public share immediately even with PUBLIC_SHARE_ENABLED=true.
    const anonFrozen = await worker.fetch(
      new Request(origin + share.url),
      recoveryEnv,
      createExecutionContext(),
    );
    expect(anonFrozen.status).toBe(404);
    expect(anonFrozen.headers.get("cache-control")).toBe("private, no-store");

    // Maintenance mode pauses new writes.
    const maintOwner = await makeOwner({ ...bindings, MAINTENANCE_MODE: "true" });
    expect((await maintOwner.api("/api/moments", "POST", { content: "paused write" })).status).toBe(
      503,
    );

    // Enter sticky recovery freeze via owner endpoint; survives even if env flag is omitted.
    expect(
      (
        await api(
          "/api/settings/security/recovery/freeze",
          "POST",
          { reason: "drill" },
          { origin: "https://foreign.invalid" },
        )
      ).status,
    ).toBe(403);
    expect(
      (await api("/api/settings/security/recovery", "GET", undefined, { cookie: "" })).status,
    ).toBe(401);
    const freezeRes = await api("/api/settings/security/recovery/freeze", "POST", {
      reason: "drill_freeze",
    });
    expect(freezeRes.status).toBe(200);
    expect(await freezeRes.json()).toMatchObject({ mode: "recovery", frozen: true });

    // Writes, scheduler, share access, and machine RPC are all blocked while frozen.
    expect((await api("/api/moments", "POST", { content: "blocked" })).status).toBe(503);
    const anonSticky = await worker.fetch(
      new Request(origin + share.url),
      shareEnabled,
      createExecutionContext(),
    );
    expect(anonSticky.status).toBe(404);

    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    await runInDurableObject(hub, async (instance, state) => {
      await expect(instance.tickScheduler()).rejects.toThrow(/冻结/);
      await expect(instance.callMachineRpc("stat", { path: "." })).rejects.toThrow(/冻结/);
      await expect(instance.dispatchPendingOutbound()).rejects.toThrow(/冻结/);
      await expect(instance.handleFeishuWebhook({ rawBody: "{}", headers: {} })).rejects.toThrow(
        /冻结/,
      );
      await expect(instance.resolveApproval("old", { decision: "approve" })).rejects.toThrow(
        /冻结/,
      );
      await expect(
        instance.testCapability({ capability: "mcp", server_id: "old" }),
      ).rejects.toThrow(/冻结/);
      await instance.alarm();
      const restarted = new UserHub(state, recoveryEnv);
      await restarted.alarm();
      await expect(restarted.tickScheduler()).rejects.toThrow(/冻结/);
      expect(await restarted.getRecoveryStatus()).toMatchObject({
        mode: "recovery",
        external: true,
      });
    });
    const statusAfterAlarm = await hub.getRecoveryStatus();
    expect(statusAfterAlarm.frozen).toBe(true);
  });

  it("requires a fresh owner verification after an external freeze even when the old snapshot was already released", async () => {
    const { api } = await makeOwner();
    const path = "/api/settings/security/recovery";
    await api(`${path}/freeze`, "POST", { reason: "first drill" });
    const checked = await api(`${path}/reconcile`, "POST", { audit_reference: "first audit" });
    expect(checked.status).toBe(200);
    const { reconciliation_id } = (await checked.json()) as { reconciliation_id: string };
    const confirmation = { confirm_verified: true, reconciliation_id };
    expect(
      (await api(`${path}/unfreeze`, "POST", { ...confirmation, confirm_verified: false })).status,
    ).toBe(400);
    expect((await api(`${path}/unfreeze`, "POST", confirmation)).status).toBe(200);
    const hub = bindings.USER_HUB.getByName("owner");
    await runInDurableObject(hub, async (_, state) => {
      const restored = new UserHub(state, { ...bindings, RECOVERY_MODE: "true" });
      expect(await restored.getRecoveryStatus()).toMatchObject({
        frozen: true,
        reconciliation: null,
      });
      const restarted = new UserHub(state, bindings);
      expect(await restarted.getRecoveryStatus()).toMatchObject({
        frozen: true,
        reconciliation: null,
      });
      await expect(restarted.unfreezeRecovery(confirmation)).rejects.toThrow(/对账/);
    });
  });

  it("reconciles restored snapshot against out-of-snapshot audit evidence, quarantines unknown outcomes, and requires explicit owner unfreeze", async () => {
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    await runInDurableObject(hub, async (instance, state) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(state.storage);
      const now = Date.now();

      // Synthetic old snapshot containing:
      // 1) a moment later deleted outside the snapshot
      // 2) an artifact with an active share later revoked outside the snapshot
      // 3) an old pending approval
      // 4) an outbox message representing a completed external op
      // 5) an outbox message with unknown external outcome
      // 6) one present R2 object and one missing R2 object
      const presentKey = `moments/owner/${crypto.randomUUID()}.png`;
      const missingKey = `moments/owner/${crypto.randomUUID()}.png`;
      await bindings.MEDIA.put(presentKey, new Uint8Array([1, 2, 3]), {
        httpMetadata: { contentType: "image/png" },
      });

      await db.run(
        `INSERT INTO moments (id, content, client_event_id, happened_at, created_at, updated_at)
         VALUES ('mom_deleted_later', 'stale', 'evt_del_1', ?, ?, ?),
                ('mom_with_media', 'media', 'evt_keep_1', ?, ?, ?)`,
        now,
        now,
        now,
        now,
        now,
        now,
      );
      await db.run(
        `INSERT INTO moment_attachments (id, moment_id, kind, r2_key, sort_order, created_at)
         VALUES ('att_ok', 'mom_with_media', 'image', ?, 0, ?),
                ('att_miss', 'mom_with_media', 'image', ?, 1, ?)`,
        presentKey,
        now,
        missingKey,
        now,
      );
      await db.run(
        `INSERT INTO artifacts (id, title, type, current_version, share_epoch, created_at, updated_at)
         VALUES ('art_revoked', 'doc', 'document', 1, 1, ?, ?)`,
        now,
        now,
      );
      await db.run(
        `INSERT INTO artifact_revisions (id, artifact_id, version, title, type, mime_type, content_text, created_at)
         VALUES ('arev_r1', 'art_revoked', 1, 'doc', 'document', 'text/plain', 'body', ?)`,
        now,
      );
      await db.run(
        `INSERT INTO artifact_shares (artifact_id, version, token_hash, binding_id, updated_at)
         VALUES ('art_revoked', 1, 'hash_revoked_1', 'binding_old_1', ?)`,
        now,
      );
      await db.run(
        `INSERT INTO approvals (id, session_id, tool_name, status, expires_at, created_at)
         VALUES ('apr_old', 'main', 'machine_exec', 'pending', ?, ?)`,
        now + 60_000,
        now,
      );
      await db.run(
        `INSERT INTO outbox (id, target_channel, channel, turn_id, dispatch_status, created_at)
         VALUES ('out_done', 'chat:feishu', 'feishu', 't1', 'pending', ?),
                ('out_unknown', 'chat:feishu', 'feishu', 't2', 'pending', ?)`,
        now,
        now,
      );

      await db.run(
        `INSERT INTO app_config(key, value_json, encrypted, updated_at) VALUES
        ('browser_handoff:waiting', '{"id":"waiting","status":"waiting"}', 0, ?),
        ('browser_handoff:released', '{"id":"released","status":"released","resume_pending":true}', 0, ?),
        ('model_config', ?, 1, ?)`,
        now,
        now,
        JSON.stringify({ api_key_enc: await encryptSecret("drill-credential", bindings) }),
        now,
      );
      await instance.freezeRecovery("restore_drill");
      const evidence = {
        audit_reference: "external-audit-1",
        deleted_moment_ids: ["mom_deleted_later"],
        revoked_artifact_ids: ["art_revoked"],
        completed_external_ops: [{ outbox_id: "out_done", channel: "feishu" as const }],
        unknown_outcome_ops: [{ outbox_id: "out_unknown" }],
      };
      const summary = await reconcileRecoverySnapshot(
        recoveryPorts,
        db,
        bindings,
        evidence,
        now + 1000,
      );

      expect(summary.reapplied_deleted_moments).toBe(1);
      expect(summary.reapplied_revoked_shares).toBe(1);
      expect(summary.quarantined_pending_approvals).toBe(1);
      expect(
        await db.all(`SELECT json_extract(value_json, '$.status') AS status,
        json_extract(value_json, '$.resume_pending') AS pending FROM app_config
        WHERE key GLOB 'browser_handoff:*' ORDER BY key DESC`),
      ).toEqual([
        { status: "expired", pending: 0 },
        { status: "expired", pending: 0 },
      ]);
      expect(summary.settled_completed_external_ops).toBe(1);
      expect(summary.quarantined_unknown_outcomes).toBe(1);
      expect(summary.verified_r2_objects).toBe(1);
      expect(summary.missing_r2_objects).toBe(1);

      // Deleted moment stays deleted, revoked share stays revoked, approval is expired.
      expect(
        await db.get<{ deleted_at: number | null }>(
          `SELECT deleted_at FROM moments WHERE id = 'mom_deleted_later'`,
        ),
      ).toMatchObject({ deleted_at: now + 1000 });
      expect(
        await db.get(`SELECT * FROM artifact_shares WHERE artifact_id = 'art_revoked'`),
      ).toBeUndefined();
      expect(
        await db.get<{ status: string }>(`SELECT status FROM approvals WHERE id = 'apr_old'`),
      ).toEqual({ status: "expired" });

      // Cannot unfreeze while out-of-snapshot RECOVERY_MODE=true is still set.
      await expect(
        unfreezeRecoveryMode(
          recoveryPorts,
          { ...bindings, RECOVERY_MODE: "true" },
          db,
          { confirm_verified: true, reconciliation_id: summary.reconciliation_id },
          now + 2000,
        ),
      ).rejects.toThrow(/RECOVERY_MODE/);

      // Missing objects must be restored and checked again before release.
      await expect(
        unfreezeRecoveryMode(
          recoveryPorts,
          bindings,
          db,
          { confirm_verified: true, reconciliation_id: summary.reconciliation_id },
          now + 2000,
        ),
      ).rejects.toThrow(/R2/);

      await bindings.MEDIA.put(missingKey, new Uint8Array([4, 5, 6]));
      const verified = await instance.reconcileRecovery(evidence);
      expect(verified.missing_r2_objects).toBe(0);
      await expect(
        instance.unfreezeRecovery({
          confirm_verified: true,
          reconciliation_id: summary.reconciliation_id,
        }),
      ).rejects.toThrow();
      await expect(
        unfreezeRecoveryMode(
          recoveryPorts,
          { ...bindings, DATA_ENCRYPTION_KEY: "wrong-drill-key" },
          db,
          { confirm_verified: true, reconciliation_id: verified.reconciliation_id },
          now + 3000,
        ),
      ).rejects.toThrow(/密钥/);
      const unfrozen = await instance.unfreezeRecovery({
        confirm_verified: true,
        reconciliation_id: verified.reconciliation_id,
      });
      expect(unfrozen.frozen).toBe(false);
      expect(await instance.dispatchPendingOutbound()).toEqual([]);
      expect(await getOutboundDelivery(db, "feishu", "out_done")).toMatchObject({
        delivery_status: "delivered",
      });
      expect(await getOutboundDelivery(db, "feishu", "out_unknown")).toMatchObject({
        delivery_status: "unknown_outcome",
        next_retry_at: null,
      });
    });
  });

  it("disconnects active machine and view sockets on freeze and blocks view WS upgrades without sending browser.view or desktop.open RPCs", async () => {
    const { api, cookie } = await makeOwner();
    const session = machineInstallationSchema.parse(
      await (
        await api("/api/settings/capabilities/machines/installations", "POST", { role: "server" })
      ).json(),
    );
    const { node_id, token } = (await (
      await api("/api/machine/pair", "POST", {
        pairing_code: session.pairing_code,
        hostname: "recovery-drill-host",
      })
    ).json()) as { node_id: string; token: string };

    const machineUpgrade = await worker.fetch(
      new Request(`${origin}/api/machine/ws`, {
        headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" },
      }),
      bindings,
      createExecutionContext(),
    );
    expect(machineUpgrade.status).toBe(101);
    const machineWs = machineUpgrade.webSocket!;
    machineWs.accept();
    const machineClosed = new Promise<CloseEvent>((resolve) => {
      machineWs.addEventListener("close", (event) => resolve(event));
    });

    const rpcs: MachineRpcRequest[] = [];
    machineWs.addEventListener("message", ({ data }) => {
      const parsed = JSON.parse(String(data)) as { type?: string };
      if (parsed.type !== "rpc_request") return;
      const rpc = machineRpcRequestSchema.parse(parsed);
      rpcs.push(rpc);
      machineWs.send(
        JSON.stringify({
          type: "rpc_response",
          id: rpc.id,
          method: rpc.method,
          ok: true,
          result: {},
        }),
      );
    });

    machineWs.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 2,
        hostname: "recovery-drill-host",
        platform: "linux",
        nodeVersion: "22.0.0",
        workspace: "/tmp/drill",
        capabilities: ["browser.view", "desktop.open", "view.release"],
      }),
    );

    const viewPath = `/api/settings/capabilities/machines/${node_id}/view?kind=browser&mode=control&space=1`;
    const desktopViewPath = `/api/settings/capabilities/machines/${node_id}/view?kind=desktop&mode=observe&space=1`;

    // Wait briefly until hello is processed and socket is online, then open an active view.
    let viewWs: WebSocket | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await worker.fetch(
        new Request(origin + viewPath, { headers: { cookie, origin, Upgrade: "websocket" } }),
        bindings,
        createExecutionContext(),
      );
      if (res.status === 101 && res.webSocket) {
        viewWs = res.webSocket;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(viewWs).toBeDefined();
    viewWs!.accept();
    const viewClosed = new Promise<void>((resolve) => {
      viewWs!.addEventListener("close", () => resolve());
    });
    for (let attempt = 0; attempt < 20 && rpcs.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(rpcs.map((rpc) => rpc.method)).toEqual(["browser.view"]);
    rpcs.length = 0;

    // Freezing disconnects existing machine control and view sockets.
    const freezeRes = await api("/api/settings/security/recovery/freeze", "POST", {
      reason: "block_machine_views",
    });
    expect(freezeRes.status).toBe(200);
    await Promise.all([machineClosed, viewClosed]);

    // Gateway rejects both browser and desktop view upgrades under sticky freeze and RECOVERY_MODE=true.
    for (const targetEnv of [bindings, { ...bindings, RECOVERY_MODE: "true" }]) {
      for (const path of [viewPath, desktopViewPath]) {
        const res = await worker.fetch(
          new Request(origin + path, { headers: { cookie, origin, Upgrade: "websocket" } }),
          targetEnv,
          createExecutionContext(),
        );
        expect(res.status).toBe(503);
      }
    }

    // Direct DO fetch on viewPath also fails closed with 503 and emits zero RPCs.
    const hub = bindings.USER_HUB.get(bindings.USER_HUB.idFromName("owner"));
    const ownerSession = JSON.stringify({
      sub: "owner",
      ver: 1,
      iat: Date.now(),
      exp: Date.now() + 60_000,
    });
    await runInDurableObject(hub, async (instance, state) => {
      for (const path of [viewPath, desktopViewPath]) {
        const res = await instance.fetch(
          new Request(origin + path, {
            headers: { Upgrade: "websocket", "X-Hub-Session": ownerSession },
          }),
        );
        expect(res.status).toBe(503);
      }
      expect(
        state.getWebSockets("machine").filter((ws) => ws.readyState === WebSocket.OPEN),
      ).toEqual([]);
      expect(
        state.getWebSockets("desktop").filter((ws) => ws.readyState === WebSocket.OPEN),
      ).toEqual([]);
    });

    expect(rpcs).toEqual([]);
  });
});
