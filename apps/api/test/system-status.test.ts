import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { machineInstallationSchema, systemStatusSchema } from "@shiguang/shared";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { BACKUP_REGISTRY_KEY } from "../src/durable/backup-coordinator";
import { getHub } from "../src/durable/user-hub";
import { setConfig } from "../src/durable/repos/settings";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { issueSessionToken, SESSION_COOKIE } from "../src/lib/session";
import { modelFingerprint } from "../src/services/model-availability";
import { resolveRuntimeModel } from "../src/services/model-runtime";
import { encryptSecret } from "../src/lib/secrets";

const baseBindings = env as unknown as Env;
const DAY_MS = 24 * 60 * 60 * 1000;

async function ownerCookie(bindings: Env = baseBindings): Promise<string> {
  return `${SESSION_COOKIE}=${await issueSessionToken(bindings.SESSION_SECRET!, 1)}`;
}

async function seedBackupRegistry(
  bindings: Env,
  state: {
    latest_verified_id: string | null;
    last_attempt: {
      kind: "daily" | "pre_release" | "manual";
      status: "in_progress" | "verified" | "failed";
      started_at: string;
      finished_at: string | null;
      error_code: string | null;
    } | null;
    points: Array<{
      id: string;
      kind: "daily";
      idempotency_key: null;
      status: "verified";
      created_at: string;
      verified_at: string;
      app_version: string;
      business_schema_version: number;
      runtime_schema_version: number;
      key_id: string;
      object_key_ids: string[];
      manifest_key: string;
      db_snapshot_key: string;
      object_keys: string[];
      object_count: number;
      deduplicated_count: number;
      db_bytes: number;
      total_bytes: number;
      db_sha256: string;
      manifest_checksum: string;
    }>;
  },
) {
  const hub = getHub(bindings);
  await runInDurableObject(hub, async (instance, doState) => {
    await instance.bootstrap();
    const db = new DurableObjectSqliteDatabase(doState.storage);
    await setConfig(db, BACKUP_REGISTRY_KEY, JSON.stringify(state), false, Date.now());
  });
}

function makeBackupPoint(id: string, verifiedAt: string) {
  return {
    id,
    kind: "daily" as const,
    idempotency_key: null,
    status: "verified" as const,
    created_at: verifiedAt,
    verified_at: verifiedAt,
    app_version: "0.1.0",
    business_schema_version: 1,
    runtime_schema_version: 1,
    key_id: "backup-key-secret",
    object_key_ids: ["backup-key-secret"],
    manifest_key: "manifests/secret.json.enc",
    db_snapshot_key: "db/secret.json.enc",
    object_keys: ["objects/secret.enc"],
    object_count: 1,
    deduplicated_count: 0,
    db_bytes: 128,
    total_bytes: 256,
    db_sha256: "abc",
    manifest_checksum: "def",
  };
}

describe("Owner-only read-only system status (#48)", () => {
  beforeEach(async () => {
    await reset();
  });

  it("requires owner auth and returns unknown rather than ok for mock, missing backup, and no devices", async () => {
    const unauth = await app.request("/api/settings/system-status", {}, baseBindings);
    expect(unauth.status).toBe(401);

    const cookie = await ownerCookie();
    const res = await app.request(
      "/api/settings/system-status",
      { headers: { cookie } },
      baseBindings,
    );
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, unknown>>();
    const status = systemStatusSchema.parse(body);

    expect(status.version).toBe("0.1.0");
    expect(status.backup).toEqual({ status: "unknown", verified_at: null });
    expect(status.model).toEqual({ status: "unknown", verified_at: null });
    expect(status.scheduler).toEqual({ status: "ok" });
    expect(status.machine).toEqual({ status: "unknown", online_count: 0, total_count: 0 });
    expect(status.storage).toEqual({ sqlite: "ok", r2: "ok" });
    expect(Object.keys(body).sort()).toEqual([
      "backup",
      "checked_at",
      "machine",
      "model",
      "scheduler",
      "storage",
      "version",
    ]);
  });

  it("reports backup wired dynamically and rejects stale or failed backups", async () => {
    const isolatedEnv: Env = {
      ...baseBindings,
      BACKUP_BUCKET: { ...baseBindings.MEDIA } as unknown as R2Bucket,
    };
    const now = Date.now();
    const freshIso = new Date(now - 60_000).toISOString();
    await seedBackupRegistry(baseBindings, {
      latest_verified_id: "bkp_fresh",
      last_attempt: {
        kind: "daily",
        status: "verified",
        started_at: freshIso,
        finished_at: freshIso,
        error_code: null,
      },
      points: [makeBackupPoint("bkp_fresh", freshIso)],
    });

    const readIsolated = async () =>
      runInDurableObject(getHub(baseBindings), async (instance) => {
        const holder = instance as unknown as { env: Env };
        const prev = holder.env;
        holder.env = isolatedEnv;
        try {
          return {
            status: await instance.getSystemStatus("ok"),
            health: await instance.healthDiagnostics(),
          };
        } finally {
          holder.env = prev;
        }
      });

    const okResult = await readIsolated();
    const okJson = JSON.stringify(okResult.status);
    const okStatus = systemStatusSchema.parse(okResult.status);
    expect(okStatus.backup).toEqual({ status: "ok", verified_at: freshIso });
    expect(okJson).not.toContain("backup-key-secret");
    expect(okJson).not.toContain("manifests/secret.json.enc");
    expect(okResult.health.backup).toMatchObject({ status: "ok", wired: true });

    const staleIso = new Date(now - DAY_MS - 60_000).toISOString();
    await seedBackupRegistry(baseBindings, {
      latest_verified_id: "bkp_stale",
      last_attempt: {
        kind: "daily",
        status: "verified",
        started_at: staleIso,
        finished_at: staleIso,
        error_code: null,
      },
      points: [makeBackupPoint("bkp_stale", staleIso)],
    });
    const staleResult = await readIsolated();
    expect(systemStatusSchema.parse(staleResult.status).backup).toEqual({
      status: "unknown",
      verified_at: staleIso,
    });

    await seedBackupRegistry(baseBindings, {
      latest_verified_id: "bkp_fresh",
      last_attempt: {
        kind: "daily",
        status: "failed",
        started_at: freshIso,
        finished_at: freshIso,
        error_code: "UPLOAD_FAILED",
      },
      points: [makeBackupPoint("bkp_fresh", freshIso)],
    });
    const failedResult = await readIsolated();
    const failedText = JSON.stringify(failedResult.status);
    expect(systemStatusSchema.parse(failedResult.status).backup).toEqual({
      status: "degraded",
      verified_at: freshIso,
    });
    expect(failedText).not.toContain("UPLOAD_FAILED");
  });

  it("distinguishes fresh, legacy untimestamped, stale, and blocked model verification", async () => {
    const hub = getHub(baseBindings);
    const key = "sk-system-status-secret";
    const baseUrl = "https://api.openai.com/v1";
    const model = "gpt-4o";
    const envWithDek: Env = {
      ...baseBindings,
      DATA_ENCRYPTION_KEY: "status-test-dek-0123456789abcdef01",
      DATA_ENCRYPTION_KEY_ID: "k1",
    };
    const fp = await modelFingerprint("openai", baseUrl, key, [model, model, model], undefined);
    const enc = await encryptSecret(key, envWithDek);
    const now = Date.now();

    const readModelStatus = async (verification: Record<string, unknown>) =>
      runInDurableObject(hub, async (instance, doState) => {
        await instance.bootstrap();
        const db = new DurableObjectSqliteDatabase(doState.storage);
        await setConfig(
          db,
          "model_config",
          JSON.stringify({
            provider: "openai",
            base_url: baseUrl,
            model,
            api_key_enc: enc,
            key_origin: new URL(baseUrl).origin,
            verification,
          }),
          true,
          now,
        );
        const holder = instance as unknown as { env: Env };
        const prev = holder.env;
        holder.env = envWithDek;
        try {
          const status = await instance.getSystemStatus("ok");
          const raw = JSON.stringify(status);
          expect(raw).not.toContain(key);
          return systemStatusSchema.parse(status);
        } finally {
          holder.env = prev;
        }
      });

    // Legacy untimestamped verification -> unknown
    expect((await readModelStatus({ fingerprint: fp, id: "v_legacy" })).model).toEqual({
      status: "unknown",
      verified_at: null,
    });

    // Fresh verifiedAt -> ok
    const freshAt = now - 60_000;
    expect(
      (await readModelStatus({ fingerprint: fp, id: "v_fresh", verifiedAt: freshAt })).model,
    ).toEqual({
      status: "ok",
      verified_at: new Date(freshAt).toISOString(),
    });

    // Stale (>24h) verifiedAt -> unknown
    const staleAt = now - DAY_MS - 60_000;
    expect(
      (await readModelStatus({ fingerprint: fp, id: "v_stale", verifiedAt: staleAt })).model,
    ).toEqual({
      status: "unknown",
      verified_at: new Date(staleAt).toISOString(),
    });

    // Explicit blocked failure -> degraded
    expect(
      (
        await readModelStatus({
          fingerprint: fp,
          id: "v_blocked",
          verifiedAt: freshAt,
          failure: { reason: "auth_failed" },
        })
      ).model,
    ).toEqual({
      status: "degraded",
      verified_at: new Date(freshAt).toISOString(),
    });
  });

  it("checks machine heartbeat freshness, hides device identifiers, and surfaces scheduler/R2 faults", async () => {
    const cookie = await ownerCookie();
    const request = (path: string, body?: unknown) =>
      app.request(
        path,
        {
          method: body === undefined ? "GET" : "POST",
          headers: { cookie, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        baseBindings,
      );

    const session = machineInstallationSchema.parse(
      await (
        await request("/api/settings/capabilities/machines/installations", { role: "server" })
      ).json(),
    );
    const { node_id, token } = await (
      await request("/api/machine/pair", {
        pairing_code: session.pairing_code,
        hostname: "secret-host-01",
      })
    ).json<{ node_id: string; token: string }>();

    const upgrade = await app.request(
      "/api/machine/ws",
      { headers: { Authorization: `Bearer ${token}`, Upgrade: "websocket" } },
      baseBindings,
    );
    const ws = upgrade.webSocket!;
    ws.accept();
    ws.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 2,
        hostname: "secret-host-01",
        platform: "linux",
        nodeVersion: "dev",
        workspace: "/workspace/secret",
        capabilities: ["read"],
      }),
    );

    const hub = getHub(baseBindings);
    await expect
      .poll(async () => (await hub.listMachineNodes()).find((n) => n.id === node_id)?.status)
      .toBe("online");

    const onlineRes = await app.request(
      "/api/settings/system-status",
      { headers: { cookie } },
      baseBindings,
    );
    const onlineText = await onlineRes.text();
    const onlineStatus = systemStatusSchema.parse(JSON.parse(onlineText));
    expect(onlineStatus.machine).toEqual({ status: "ok", online_count: 1, total_count: 1 });
    expect(onlineText).not.toContain(node_id);
    expect(onlineText).not.toContain("secret-host-01");
    expect(onlineText).not.toContain("/workspace/secret");

    // Stale heartbeat while socket stays connected -> unknown, not ok
    await runInDurableObject(hub, async (_instance, doState) => {
      doState.storage.sql.exec(
        "UPDATE machine_nodes SET last_heartbeat_at = ? WHERE id = ?",
        Date.now() - DAY_MS - 60_000,
        node_id,
      );
    });
    const staleHbStatus = systemStatusSchema.parse(
      await (
        await app.request("/api/settings/system-status", { headers: { cookie } }, baseBindings)
      ).json(),
    );
    expect(staleHbStatus.machine).toEqual({ status: "unknown", online_count: 0, total_count: 1 });

    // Offline enabled device -> degraded
    ws.close();
    await expect
      .poll(async () => (await hub.listMachineNodes()).find((n) => n.id === node_id)?.status)
      .toBe("offline");
    const offlineStatus = systemStatusSchema.parse(
      await (
        await app.request("/api/settings/system-status", { headers: { cookie } }, baseBindings)
      ).json(),
    );
    expect(offlineStatus.machine).toEqual({ status: "degraded", online_count: 0, total_count: 1 });

    // Enabled trigger with missing alarm -> scheduler degraded; R2 failure -> storage.r2 degraded (HTTP 200)
    await runInDurableObject(hub, async (_instance, doState) => {
      const t = Date.now();
      doState.storage.sql.exec(
        `INSERT INTO tasks (id, kind, title, prompt, status, created_at, updated_at)
         VALUES ('task_sched', 'routine', 't', 'p', 'scheduled', ?, ?)`,
        t,
        t,
      );
      doState.storage.sql.exec(
        `INSERT INTO task_triggers (id, task_id, trigger_kind, cron_expr, timezone, next_fire_at, enabled, created_at, updated_at)
         VALUES ('trg_sched', 'task_sched', 'cron', '0 8 * * *', 'UTC', ?, 1, ?, ?)`,
        t + 60_000,
        t,
        t,
      );
      await doState.storage.deleteAlarm();
    });
    const brokenR2Env: Env = {
      ...baseBindings,
      MEDIA: {
        ...baseBindings.MEDIA,
        head: async () => {
          throw new Error("r2-raw-secret-error");
        },
      } as unknown as R2Bucket,
    };
    const faultRes = await app.request(
      "/api/settings/system-status",
      { headers: { cookie } },
      brokenR2Env,
    );
    expect(faultRes.status).toBe(200);
    const faultText = await faultRes.text();
    const faultStatus = systemStatusSchema.parse(JSON.parse(faultText));
    expect(faultStatus.scheduler.status).toBe("degraded");
    expect(faultStatus.storage).toEqual({ sqlite: "ok", r2: "degraded" });
    expect(faultText).not.toContain("r2-raw-secret-error");
  });

  it("persists verifiedAt when recording live or draft model test results", async () => {
    const hub = getHub(baseBindings);
    const envWithDek: Env = {
      ...baseBindings,
      DATA_ENCRYPTION_KEY: "status-test-dek-0123456789abcdef01",
      DATA_ENCRYPTION_KEY_ID: "k1",
    };

    const result = await runInDurableObject(hub, async (instance, doState) => {
      await instance.bootstrap();
      const db = new DurableObjectSqliteDatabase(doState.storage);
      const draftInput = {
        provider: "openai" as const,
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o",
        api_key: "sk-draft-verified-secret",
      };
      const draft = await resolveRuntimeModel(db, envWithDek, draftInput, false, Date.now());
      expect(await draft.recordModelResult(undefined, true)).toBe(true);
      const saved = await resolveRuntimeModel(db, envWithDek, draftInput, true, Date.now());
      expect(saved.verifiedAt).toEqual(expect.any(Number));

      const holder = instance as unknown as { env: Env };
      const prev = holder.env;
      holder.env = envWithDek;
      try {
        return systemStatusSchema.parse(await instance.getSystemStatus("ok"));
      } finally {
        holder.env = prev;
      }
    });

    expect(result.model.status).toBe("ok");
    expect(result.model.verified_at).toBeTruthy();
  });
});
