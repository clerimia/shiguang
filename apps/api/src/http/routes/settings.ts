import { recoveryEvidenceSchema } from "../../durable/recovery-mode";
import { Hono } from "hono";
import {
  botUpdateSchema,
  capabilityTestSchema,
  feishuConfigUpdateSchema,
  machineInstallationCreateSchema,
  machineBrowserSchema,
  machineMaintenanceSchema,
  machineViewSchema,
  machineViewReleaseRequestSchema,
  machineViewReleaseResponseSchema,
  machineNodeUpdateSchema,
  machinePatchSchema,
  mcpServerCreateSchema,
  mcpServerUpdateSchema,
  modelConfigUpdateSchema,
  modelDiscoverRequestSchema,
  modelDiscoverResponseSchema,
  modelProbeResponseSchema,
  notificationPreferencesSchema,
  ownerPreferencesUpdateSchema,
  searchCapabilityUpdateSchema,
  settingsOverviewSchema,
  settingsUsageSchema,
  skillUpdateSchema,
  systemStatusSchema,
} from "@shiguang/shared";
import { z } from "zod";
import { assertMaintenanceConfirm, assertOwnerBrowserInput } from "../../agent/machine-policy";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import { AVATAR_MAX_REQUEST_BYTES, isAvatarOwnedBy, sanitizeAvatar } from "../../services/avatar";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";
import { probeR2 } from "./health";

export const settingsRoutes = new Hono<AppEnv>().basePath("/api/settings");

const readBoundedAvatarBody = async (request: Request): Promise<Uint8Array> => {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > AVATAR_MAX_REQUEST_BYTES) {
      throw badRequest("avatar request is too large");
    }
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > AVATAR_MAX_REQUEST_BYTES) {
        try {
          await reader.cancel();
        } catch {
          /* request rejection is final */
        }
        throw badRequest("avatar request is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
};
settingsRoutes.post("/avatar", async (c) => {
  const body = await readBoundedAvatarBody(c.req.raw);
  const form = await new Response(body, { headers: c.req.raw.headers })
    .formData()
    .catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw badRequest("缺少 file 字段");
  let avatar;
  try {
    avatar = await sanitizeAvatar(file);
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : "头像文件无效");
  }
  const ownerId = c.var.session.sub;
  const id = crypto.randomUUID();
  const r2Key = `avatars/${ownerId}/${id}.png`;
  await c.env.MEDIA.put(r2Key, avatar.bytes, { httpMetadata: { contentType: avatar.mimeType } });
  return c.json(
    {
      id,
      r2_key: r2Key,
      url: `/api/media/${r2Key}`,
      mime_type: avatar.mimeType,
      size_bytes: avatar.bytes.length,
      width: avatar.width,
      height: avatar.height,
    },
    201,
  );
});

settingsRoutes.delete("/avatar/:id", async (c) => {
  const ownerId = c.var.session.sub;
  const key = `avatars/${ownerId}/${c.req.param("id")}.png`;
  if (!isAvatarOwnedBy(key, ownerId)) throw badRequest("头像引用无效");
  return c.json({ ok: await getHub(c.env).discardAvatar(key) });
});

const generalUpdateSchema = z
  .object({
    owner_display_name: ownerPreferencesUpdateSchema.shape.display_name,
    font_scale: ownerPreferencesUpdateSchema.shape.font_scale,
    bot_name: botUpdateSchema.shape.name,
    avatar_url: botUpdateSchema.shape.avatar_url,
    briefing_time: botUpdateSchema.shape.briefing_time,
    evening_briefing_time: botUpdateSchema.shape.evening_briefing_time,
    timezone: botUpdateSchema.shape.timezone,
    notifications: notificationPreferencesSchema.optional(),
  })
  .strict();

const soulSaveSchema = z.strictObject({
  content_md: z.string().max(100_000),
  expected_version: z.number().int().nonnegative(),
});

settingsRoutes.get("/overview", async (c) => {
  return c.json(settingsOverviewSchema.parse(await getHub(c.env).getSettingsOverview()));
});

/* Group 2: Model & Usage */
settingsRoutes.get("/model", async (c) => c.json(await getHub(c.env).getModelConfig()));
settingsRoutes.put("/model", async (c) => {
  const input = await readJson(c, modelConfigUpdateSchema);
  return c.json(await getHub(c.env).saveModelConfig(input));
});
settingsRoutes.post("/model/test", async (c) => {
  const raw = await c.req.text();
  const input = raw.trim() ? modelConfigUpdateSchema.parse(JSON.parse(raw)) : {};
  return c.json(await getHub(c.env).testModel(input));
});
settingsRoutes.post("/model/discover", async (c) => {
  const raw = await c.req.text();
  const input = raw.trim() ? modelDiscoverRequestSchema.parse(JSON.parse(raw)) : {};
  return c.json(modelDiscoverResponseSchema.parse(await getHub(c.env).discoverModels(input)));
});
settingsRoutes.post("/model/probe", async (c) => {
  return c.json(modelProbeResponseSchema.parse(await getHub(c.env).probeModel()));
});
settingsRoutes.get("/usage", async (c) => {
  return c.json(settingsUsageSchema.parse(await getHub(c.env).settingsUsage()));
});
settingsRoutes.get("/system-status", async (c) => {
  const r2 = await probeR2(c.env.MEDIA);
  return c.json(systemStatusSchema.parse(await getHub(c.env).getSystemStatus(r2.status)));
});

/* Group 3: Capabilities & Connectors */
settingsRoutes.get("/capabilities", async (c) =>
  c.json(await getHub(c.env).getCapabilitiesConfig()),
);
settingsRoutes.put("/capabilities/search", async (c) => {
  const input = await readJson(c, searchCapabilityUpdateSchema);
  return c.json(await getHub(c.env).saveSearchCapability(input));
});
settingsRoutes.put("/capabilities/feishu", async (c) => {
  const input = await readJson(c, feishuConfigUpdateSchema);
  return c.json(await getHub(c.env).saveFeishuConfig(input));
});
settingsRoutes.get("/capabilities/mcp", async (c) =>
  c.json({ items: await getHub(c.env).listMcpServers() }),
);
settingsRoutes.post("/capabilities/mcp", async (c) => {
  const input = await readJson(c, mcpServerCreateSchema);
  return c.json(await getHub(c.env).createMcpServer(input), 201);
});
settingsRoutes.patch("/capabilities/mcp/:id", async (c) => {
  const input = await readJson(c, mcpServerUpdateSchema);
  const updated = await getHub(c.env).updateMcpServer(c.req.param("id"), input);
  if (!updated) throw notFound("MCP 服务不存在");
  return c.json(updated);
});
settingsRoutes.delete("/capabilities/mcp/:id", async (c) => {
  const ok = await getHub(c.env).deleteMcpServer(c.req.param("id"));
  return c.json({ ok });
});
settingsRoutes.get("/capabilities/skills", async (c) =>
  c.json({ items: await getHub(c.env).listSkillItems() }),
);
settingsRoutes.patch("/capabilities/skills/:id", async (c) => {
  const input = await readJson(c, skillUpdateSchema);
  const updated = await getHub(c.env).updateSkillEnabled(c.req.param("id"), input.enabled);
  if (!updated) throw notFound("Skill 不存在");
  return c.json(updated);
});
settingsRoutes.get("/capabilities/machines", async (c) =>
  c.json({ items: await getHub(c.env).listMachineNodes() }),
);
settingsRoutes.post("/capabilities/machines", (c) =>
  c.json({ error: { code: "GONE", message: "请通过安装会话添加设备" } }, 410),
);
settingsRoutes.post("/capabilities/machines/installations", async (c) => {
  const input = await readJson(c, machineInstallationCreateSchema);
  return c.json(await getHub(c.env).createMachineInstallation(input), 201);
});
settingsRoutes.get("/capabilities/machines/installations/:id", async (c) =>
  c.json(await getHub(c.env).machineInstallationStatus(c.req.param("id"))),
);
settingsRoutes.post("/capabilities/machines/:id/maintenance", async (c) => {
  const input = await readJson(c, machineMaintenanceSchema);
  const id = c.req.param("id");
  assertMaintenanceConfirm(id, input);
  return c.json(await getHub(c.env).maintainMachine(id, input), 202);
});
settingsRoutes.post("/capabilities/machines/:id/browser", async (c) => {
  const input = await readJson(c, machineBrowserSchema);
  assertOwnerBrowserInput(input);
  return c.json(await getHub(c.env).callMachineRpc("browser", input, 30000, c.req.param("id")));
});
settingsRoutes.post("/capabilities/machines/:id/release", async (c) => {
  const input = await readJson(c, machineViewReleaseRequestSchema);
  return c.json(
    machineViewReleaseResponseSchema.parse(
      await getHub(c.env).releaseMachineView(c.req.param("id"), input.handoff_id),
    ),
  );
});
settingsRoutes.get("/capabilities/machines/:id/view", async (c) => {
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") return c.body(null, 426);
  if (!c.req.header("Origin")) return c.body(null, 403);
  readQuery(c, machineViewSchema);
  const request = new Request(c.req.raw);
  request.headers.set("X-Hub-Session", JSON.stringify(c.var.session));
  return getHub(c.env).fetch(request);
});
settingsRoutes.post("/capabilities/machines/:id/pairing", async (c) =>
  c.json(await getHub(c.env).pairExistingMachine(c.req.param("id"))),
);
settingsRoutes.patch("/capabilities/machines/:id", async (c) => {
  const input = await readJson(c, machinePatchSchema);
  return c.json(await getHub(c.env).patchMachineNode(c.req.param("id"), input));
});
settingsRoutes.delete("/capabilities/machines/:id", async (c) =>
  c.json(await getHub(c.env).removeMachineNode(c.req.param("id"))),
);
settingsRoutes.post("/capabilities/machines/:id/rotate-token", async (c) =>
  c.json(await getHub(c.env).rotateMachineTokenForNode(c.req.param("id"))),
);
settingsRoutes.get("/capabilities/machine", async (c) =>
  c.json({ machine: await getHub(c.env).getMachineNode() }),
);
settingsRoutes.patch("/capabilities/machine", async (c) => {
  const input = await readJson(c, machineNodeUpdateSchema);
  return c.json({ machine: await getHub(c.env).updateMachineNode(input) });
});
settingsRoutes.post("/capabilities/machine/rotate-token", async (c) => {
  return c.json(await getHub(c.env).rotateMachineToken());
});
settingsRoutes.post("/capabilities/test", async (c) => {
  const input = await readJson(c, capabilityTestSchema);
  return c.json(await getHub(c.env).testCapability(input));
});

/* Moment Write-Only Capture Webhook Settings */
settingsRoutes.get("/moment-capture", async (c) => {
  return c.json(await getHub(c.env).getMomentCaptureSettings());
});
settingsRoutes.post("/moment-capture/rotate", async (c) => {
  return c.json(await getHub(c.env).rotateMomentCaptureToken());
});
settingsRoutes.delete("/moment-capture", async (c) => {
  return c.json(await getHub(c.env).disableMomentCaptureToken());
});

/* Encryption key status & rotation (non-secret metadata only) */
settingsRoutes.get("/security/keys", async (c) => {
  return c.json(await getHub(c.env).getEncryptionKeyStatus());
});
settingsRoutes.post("/security/keys/rotate", async (c) => {
  const raw = await c.req.text();
  if (raw.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw badRequest("请求体 JSON 格式无效");
    }
    if (!z.object({}).strict().safeParse(parsed).success) {
      throw badRequest("密钥轮换请求体只能为空对象");
    }
  }
  return c.json(await getHub(c.env).rotateDataEncryptionKeys());
});

const backupTriggerSchema = z
  .object({
    kind: z.enum(["daily", "pre_release", "manual"]).optional(),
    idempotency_key: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

settingsRoutes.get("/security/backups", async (c) => {
  return c.json(await getHub(c.env).getBackupStatus());
});
settingsRoutes.post("/security/backups", async (c) => {
  const raw = await c.req.text();
  let input: z.infer<typeof backupTriggerSchema> = {};
  if (raw.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw badRequest("请求体 JSON 格式无效");
    }
    const checked = backupTriggerSchema.safeParse(parsed);
    if (!checked.success) throw badRequest("备份请求参数无效");
    input = checked.data;
  }
  return c.json(
    await getHub(c.env).runBackup({
      kind: input.kind,
      idempotencyKey: input.idempotency_key,
    }),
    201,
  );
});
settingsRoutes.post("/security/backups/:id/verify", async (c) => {
  return c.json(await getHub(c.env).verifyBackupPoint(c.req.param("id")));
});

const recoveryFreezeSchema = z.object({ reason: z.string().trim().min(1).max(200) }).strict();
const recoveryUnfreezeSchema = z
  .object({
    confirm_verified: z.literal(true),
    reconciliation_id: z.string().uuid(),
  })
  .strict();

settingsRoutes.get("/security/recovery", async (c) => {
  return c.json(await getHub(c.env).getRecoveryStatus());
});
settingsRoutes.post("/security/recovery/freeze", async (c) => {
  const input = await readJson(c, recoveryFreezeSchema);
  return c.json(await getHub(c.env).freezeRecovery(input.reason));
});
settingsRoutes.post("/security/recovery/reconcile", async (c) => {
  const input = await readJson(c, recoveryEvidenceSchema);
  const result = await getHub(c.env).reconcileRecovery(input);
  if (result.missing_r2_objects)
    return c.json(
      {
        ...result,
        error: {
          code: "RECOVERY_R2_MISSING",
          message: "R2 对象缺失，恢复保持冻结",
        },
      },
      409,
    );
  return c.json(result);
});
settingsRoutes.post("/security/recovery/unfreeze", async (c) => {
  if (c.env.RECOVERY_MODE === "true" || c.env.MAINTENANCE_MODE === "true") {
    return c.json({ error: { code: "RECOVERY_ENV_ACTIVE", message: "请先移除外部冻结开关" } }, 409);
  }
  const input = await readJson(c, recoveryUnfreezeSchema);
  return c.json(await getHub(c.env).unfreezeRecovery(input));
});

/* SOUL.md (personality & preferences) */
settingsRoutes.get("/soul", async (c) => {
  const file = await getHub(c.env).getSoulFile();
  return c.json(file);
});
settingsRoutes.put("/soul", async (c) => {
  const body = await readJson(c, soulSaveSchema);
  const result = await getHub(c.env).saveSoul(body);
  if (!result.ok) {
    return c.json(
      { error: { code: "VERSION_CONFLICT", message: "SOUL.md 已被更新" }, file: result.conflict },
      409,
    );
  }
  return c.json({ file: result.file });
});

/* Group 4: General */
settingsRoutes.get("/general", async (c) => c.json(await getHub(c.env).getGeneralSettings()));
settingsRoutes.put("/general", async (c) => {
  const body = await readJson(c, generalUpdateSchema);
  const hub = getHub(c.env);
  if (body.owner_display_name !== undefined || body.font_scale !== undefined) {
    await hub.saveOwnerPreferences({
      ...(body.owner_display_name !== undefined ? { display_name: body.owner_display_name } : {}),
      ...(body.font_scale !== undefined ? { font_scale: body.font_scale } : {}),
    });
  }
  if (
    body.bot_name !== undefined ||
    body.avatar_url !== undefined ||
    body.briefing_time !== undefined ||
    body.evening_briefing_time !== undefined ||
    body.timezone !== undefined
  ) {
    await hub.saveBot({
      ...(body.bot_name !== undefined ? { name: body.bot_name } : {}),
      ...(body.avatar_url !== undefined ? { avatar_url: body.avatar_url } : {}),
      ...(body.briefing_time !== undefined ? { briefing_time: body.briefing_time } : {}),
      ...(body.evening_briefing_time !== undefined
        ? { evening_briefing_time: body.evening_briefing_time }
        : {}),
      ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
    });
  }
  if (body.notifications !== undefined) {
    await hub.updateNotificationPreferences(body.notifications);
  }
  return c.json(await hub.getGeneralSettings());
});
