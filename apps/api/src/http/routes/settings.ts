import { Hono } from "hono";
import {
  botUpdateSchema,
  capabilityTestSchema,
  feishuConfigUpdateSchema,
  machineInstallationCreateSchema,
  machineBrowserSchema,
  machineMaintenanceSchema,
  machineViewSchema,
  machineNodeUpdateSchema,
  machinePatchSchema,
  mcpServerCreateSchema,
  mcpServerUpdateSchema,
  memoryContentMdSchema,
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
} from "@shiguang/shared";
import { z } from "zod";
import { getHub } from "../../durable/user-hub";
import { badRequest, notFound } from "../../lib/errors";
import { MAX_AVATAR_BYTES } from "../../services/avatar";
import { isSafeExternalUrl } from "../../services/link-preview";
import { requireOwnerCookieSameOrigin } from "../middleware";
import type { AppEnv } from "../types";
import { readJson, readQuery } from "../validate";

export const settingsRoutes = new Hono<AppEnv>().basePath("/api/settings");

const generalUpdateSchema = z
  .object({
    owner_display_name: ownerPreferencesUpdateSchema.shape.display_name,
    font_scale: ownerPreferencesUpdateSchema.shape.font_scale,
    bot_name: botUpdateSchema.shape.name,
    avatar: botUpdateSchema.shape.avatar,
    briefing_time: botUpdateSchema.shape.briefing_time,
    evening_briefing_time: botUpdateSchema.shape.evening_briefing_time,
    timezone: botUpdateSchema.shape.timezone,
    notifications: notificationPreferencesSchema.optional(),
  })
  .strict();

const soulSaveSchema = z.object({
  content_md: memoryContentMdSchema,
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
  if (input.action === "uninstall" && input.confirm !== id) throw badRequest("请确认卸载目标设备");
  return c.json(await getHub(c.env).maintainMachine(id, input), 202);
});
settingsRoutes.post("/capabilities/machines/:id/browser", async (c) => {
  const input = await readJson(c, machineBrowserSchema);
  if (input.action === "resume") throw badRequest("请显式交还控制权");
  if (input.url !== undefined && !isSafeExternalUrl(input.url))
    throw badRequest("需要有效的公开网页地址");
  if (input.spaceId && input.spaceId > 2) throw badRequest("无效的浏览器空间");
  return c.json(await getHub(c.env).callMachineRpc("browser", input, 30000, c.req.param("id")));
});
settingsRoutes.post("/capabilities/machines/:id/release", async (c) => {
  await readJson(c, z.object({}).strict());
  return c.json(await getHub(c.env).releaseMachineView(c.req.param("id")));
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

/* Owner-uploaded Bot avatar */
settingsRoutes.post("/avatar", requireOwnerCookieSameOrigin, async (c) => {
  if (Number(c.req.header("content-length")) > MAX_AVATAR_BYTES + 64 * 1024) {
    throw badRequest("头像文件不能超过 2 MB");
  }
  const form = await c.req.formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !(file instanceof File) || form.getAll("file").length !== 1) {
    throw badRequest("请选择一个头像文件");
  }
  if (file.size <= 0) throw badRequest("头像文件为空");
  if (file.size > MAX_AVATAR_BYTES) throw badRequest("头像文件不能超过 2 MB");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const uploaded = await getHub(c.env).uploadAvatar({
    name: file.name,
    type: file.type,
    bytes,
  });
  return c.json(uploaded, 201);
});

/* SOUL.md (personality & preferences — owner settings only) */
settingsRoutes.get("/soul", async (c) => {
  const file = await getHub(c.env).getSoulFile();
  return c.json(file);
});
settingsRoutes.put("/soul", async (c) => {
  const body = await readJson(c, soulSaveSchema);
  await getHub(c.env).getSoulFile();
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
    body.avatar !== undefined ||
    body.briefing_time !== undefined ||
    body.evening_briefing_time !== undefined ||
    body.timezone !== undefined
  ) {
    await hub.saveBot({
      ...(body.bot_name !== undefined ? { name: body.bot_name } : {}),
      ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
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
