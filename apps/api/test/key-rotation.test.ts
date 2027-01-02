import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMcpServerRow, listMcpServerRows } from "../src/durable/repos/capabilities";
import { getConfigRow, setConfig, compareAndSetConfig } from "../src/durable/repos/settings";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";
import { app } from "../src/http/app";
import { parseCiphertextEnvelope } from "../src/lib/secrets";
import { resolveFeishuConfig, resolveSearchConfig } from "../src/services/connector-config";
import {
  decryptBackupSnapshot,
  getEncryptionKeyStatus,
  rotateDataEncryptionKeys,
  verifyBackupSnapshotDecryptable,
} from "../src/services/key-rotation";
import { resolveRuntimeModel } from "../src/services/model-runtime";

const rotationStore = {
  getMcpServerRow,
  listMcpServerRows,
  getConfigRow,
  setConfig,
  compareAndSetConfig,
};
const baseBindings = env as unknown as Env;

const login = async (bindings: Env): Promise<string> => {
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

const api = (
  bindings: Env,
  cookie: string,
  path: string,
  options: { method?: string; body?: unknown } = {},
) =>
  app.request(
    path,
    {
      method: options.method ?? "GET",
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    },
    bindings,
  );

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("Ticket #27: Key rotation interrupt/resume, re-encryption verification, and historical backup decryption", () => {
  it("rotates keys with interrupt/resume safety, verifies re-encryption, and never echoes secrets", async () => {
    const cookie = await login(baseBindings);

    // Seed all 5 credential types under k1
    expect(
      (
        await api(baseBindings, cookie, "/api/settings/model", {
          method: "PUT",
          body: { provider: "openai", api_key: "sk-rot-model-1111", model: "gpt-4o" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(baseBindings, cookie, "/api/settings/capabilities/search", {
          method: "PUT",
          body: { enabled: true, api_key: "tvly-rot-search-2222" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(baseBindings, cookie, "/api/settings/capabilities/feishu", {
          method: "PUT",
          body: {
            enabled: true,
            app_id: "cli_rot",
            app_secret: "sec-rot-feishu-3333",
            verification_token: "vt-rot-feishu-4444",
            encrypt_key: "ek-rot-feishu-5555",
          },
        })
      ).status,
    ).toBe(200);
    const mcp = await (
      await api(baseBindings, cookie, "/api/settings/capabilities/mcp", {
        method: "POST",
        body: {
          name: "Rot MCP",
          url: "https://mcp.example.test/rot",
          transport: "streamable_http",
          enabled: true,
          require_approval: true,
          auth_header: "Bearer mcp-rot-6666",
        },
      })
    ).json<{ id: string }>();
    await api(baseBindings, cookie, "/api/settings/moment-capture/rotate", { method: "POST" });

    // Take a historical backup snapshot while everything is still on k1
    const hub = getHub(baseBindings);
    const k1BackupSnapshot: {
      app_config: Record<string, string>;
      mcp_servers: Array<{ id: string; auth_header_enc: string | null }>;
    } = { app_config: {}, mcp_servers: [] };

    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      for (const key of [
        "model_config",
        "search_config",
        "feishu_config",
        "moment_capture_config",
      ]) {
        const row = await getConfigRow(db, key);
        if (row) k1BackupSnapshot.app_config[key] = row.value_json;
      }
      const mcpRow = await getMcpServerRow(db, mcp.id);
      if (mcpRow)
        k1BackupSnapshot.mcp_servers.push({
          id: mcpRow.id,
          auth_header_enc: mcpRow.auth_header_enc,
        });
    });

    // Check HTTP status endpoint before rotation
    const preStatusRes = await api(baseBindings, cookie, "/api/settings/security/keys");
    expect(preStatusRes.status).toBe(200);
    const preStatusText = await preStatusRes.text();
    expect(preStatusText).not.toContain("sk-rot-model-1111");
    expect(preStatusText).not.toContain(baseBindings.DATA_ENCRYPTION_KEY!);
    expect(JSON.parse(preStatusText)).toMatchObject({
      configured: true,
      active_key_id: "k1",
      remaining_key_ids: [],
    });

    // Configure rotation target k2 with k1 in DATA_ENCRYPTION_KEYRING
    const envK2: Env = {
      ...baseBindings,
      APP_ENV: "production",
      DATA_ENCRYPTION_KEY_ID: "k2",
      DATA_ENCRYPTION_KEY: "data-key-k2-rotated-0123456789abcdef",
      DATA_ENCRYPTION_KEYRING: JSON.stringify({
        k1: baseBindings.DATA_ENCRYPTION_KEY!,
      }),
    };

    // Simulate interruption after 2 slots during rotation!
    await runInDurableObject(hub, async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      let seen = 0;
      await expect(
        rotateDataEncryptionKeys(rotationStore, db, envK2, {
          onBeforeSlotCommit: () => {
            seen += 1;
            if (seen === 3) throw new Error("SIMULATED_WORKER_CRASH");
          },
        }),
      ).rejects.toThrow("SIMULATED_WORKER_CRASH");

      // Mid-rotation state is persisted as failed/in_progress; 2 slots are on k2, rest remain on k1
      const midStatus = await getEncryptionKeyStatus(rotationStore, db, envK2);
      expect(midStatus.rotation?.status).toBe("failed");
      expect(midStatus.rotation?.rotated_count).toBe(2);
      expect(midStatus.old_keys_retirable).toBe(false);
      expect(midStatus.remaining_key_ids).toEqual(["k1"]);
      expect(JSON.stringify(midStatus)).not.toContain("sk-rot-model-1111");
      expect(JSON.stringify(midStatus)).not.toContain("data-key-k2");

      // Resume rotation without error injection
      const completed = await rotateDataEncryptionKeys(rotationStore, db, envK2);
      expect(completed.status).toBe("completed");
      expect(completed.target_key_id).toBe("k2");
      expect(completed.already_current_count).toBe(2);
      expect(completed.rotated_count).toBe(completed.total_slots);
      expect(completed.verified_count).toBe(completed.total_slots);
      expect(completed.remaining_key_ids).toEqual([]);
      expect(completed.old_keys_retirable).toBe(true);

      // Verify every live slot now carries v2:k2: AND works with k1 REMOVED from env!
      const envK2Only: Env = {
        ...baseBindings,
        APP_ENV: "production",
        DATA_ENCRYPTION_KEY_ID: "k2",
        DATA_ENCRYPTION_KEY: envK2.DATA_ENCRYPTION_KEY,
        DATA_ENCRYPTION_KEYRING: undefined,
      };
      expect((await resolveRuntimeModel(db, envK2Only)).apiKey).toBe("sk-rot-model-1111");
      expect((await resolveSearchConfig(db, envK2Only)).apiKey).toBe("tvly-rot-search-2222");
      expect((await resolveFeishuConfig(db, envK2Only)).secrets).toMatchObject({
        appSecret: "sec-rot-feishu-3333",
        verificationToken: "vt-rot-feishu-4444",
        encryptKey: "ek-rot-feishu-5555",
      });
      const mcpAfter = await getMcpServerRow(db, mcp.id);
      expect(parseCiphertextEnvelope(mcpAfter!.auth_header_enc!)?.keyId).toBe("k2");

      const postStatus = await getEncryptionKeyStatus(rotationStore, db, envK2Only);
      expect(postStatus.old_keys_retirable).toBe(true);
      expect(postStatus.remaining_key_ids).toEqual([]);

      // Historical k1 backup snapshot remains decryptable with offline k1 key even after k1 retirement from live env
      const backupVerify = await verifyBackupSnapshotDecryptable(k1BackupSnapshot, {
        k1: baseBindings.DATA_ENCRYPTION_KEY!,
      });
      expect(backupVerify.ok).toBe(true);
      expect(backupVerify.entries.every((e) => e.status === "ok" && e.key_id === "k1")).toBe(true);

      const backupDecrypted = await decryptBackupSnapshot(k1BackupSnapshot, {
        k1: baseBindings.DATA_ENCRYPTION_KEY!,
      });
      expect(backupDecrypted.ok).toBe(true);
      expect(
        backupDecrypted.entries.find((e) => e.slot === "app_config:model_config.api_key_enc")
          ?.plaintext,
      ).toBe("sk-rot-model-1111");

      // Missing k1 key fails backup verification explicitly
      const missingBackupKey = await verifyBackupSnapshotDecryptable(k1BackupSnapshot, {
        k2: envK2.DATA_ENCRYPTION_KEY!,
      });
      expect(missingBackupKey.ok).toBe(false);
      expect(missingBackupKey.entries.every((e) => e.status === "missing_key")).toBe(true);
    });

    // HTTP POST /api/settings/security/keys/rotate works and never leaks secrets
    const httpRotateRes = await api(baseBindings, cookie, "/api/settings/security/keys/rotate", {
      method: "POST",
      body: {},
    });
    // Note: in baseBindings (k1), all slots are currently k2 so k1-only cannot decrypt k2;
    // failing closed returns 409 SECRET_DECRYPT_FAILED without leaking any secret!
    expect(httpRotateRes.status).toBe(409);
    const errText = await httpRotateRes.text();
    expect(errText).not.toContain("sk-rot-model-1111");
    expect(errText).not.toContain("data-key");
  });

  it("executes HTTP POST /api/settings/security/keys/rotate cleanly when active key matches", async () => {
    const cookie = await login(baseBindings);
    expect(
      (
        await api(baseBindings, cookie, "/api/settings/capabilities/search", {
          method: "PUT",
          body: { enabled: true, api_key: "tvly-http-rotate" },
        })
      ).status,
    ).toBe(200);

    const rotRes = await api(baseBindings, cookie, "/api/settings/security/keys/rotate", {
      method: "POST",
      body: {},
    });
    expect(rotRes.status).toBe(200);
    const body = await rotRes.json<{
      status: string;
      target_key_id: string;
      old_keys_retirable: boolean;
      remaining_key_ids: string[];
    }>();
    expect(body).toMatchObject({
      status: "completed",
      target_key_id: "k1",
      old_keys_retirable: true,
      remaining_key_ids: [],
    });
  });
});
