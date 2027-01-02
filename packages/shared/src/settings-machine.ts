import { z } from "zod";
import { machineNodeStatusSchema, machineRoleSchema, machineTrustModeSchema } from "./machine";
import { idSchema, isoTimestampSchema } from "./primitives";

// 内部共享的设备注册、安装、维护与节点状态契约，供 settings 与总契约显式重导出。
export const machineRegisterSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    role: machineRoleSchema.optional(),
    trust_mode: machineTrustModeSchema.optional(),
  })
  .strict();
export type MachineRegisterRequest = z.infer<typeof machineRegisterSchema>;

const pairingCode = z.string().trim().min(24).max(128);
export const machinePairSchema = z
  .object({
    pairing_code: pairingCode,
    hostname: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[^\p{Cc}]+$/u)
      .optional(),
  })
  .strict();

export const machineInstallationCreateSchema = z
  .object({ role: z.enum(["primary", "server"]) })
  .strict();
export type MachineInstallationCreate = z.infer<typeof machineInstallationCreateSchema>;

const reportedStage = z.enum(["checking", "downloading", "verifying", "failed"]);
export const machineInstallationProgressSchema = z
  .object({ pairing_code: pairingCode, stage: reportedStage })
  .strict();
export type MachineInstallationProgress = z.infer<typeof machineInstallationProgressSchema>;

export const machineInstallationStatusSchema = machineInstallationCreateSchema.extend({
  id: idSchema,
  stage: z.enum(["waiting", ...reportedStage.options, "paired", "online", "expired"]),
  expires_at: isoTimestampSchema,
  node_id: idSchema.nullable(),
  error: z.string().max(256).nullable(),
});
export type MachineInstallationStatus = z.infer<typeof machineInstallationStatusSchema>;

export const machineInstallationSchema = machineInstallationStatusSchema.extend({
  pairing_code: pairingCode,
  install_sh_path: z.enum(["/api/machine/install-linux.sh", "/api/machine/install.sh"]),
});
export type MachineInstallation = z.infer<typeof machineInstallationSchema>;

export const machinePatchSchema = machineRegisterSchema
  .partial()
  .extend({
    enabled: z.boolean().optional(),
  })
  .strict();
export type MachinePatch = z.infer<typeof machinePatchSchema>;

export const machineMaintenanceSchema = z
  .object({
    action: z.enum(["update", "uninstall", "enable_updates", "disable_updates"]),
    confirm: idSchema.optional(),
  })
  .strict();
export type MachineMaintenance = z.infer<typeof machineMaintenanceSchema>;

export const machineReleaseSchema = z
  .object({
    version: z.string().regex(/^v\d+\.\d+\.\d+$/),
    baseUrl: z.url({ protocol: /^https$/ }),
  })
  .strict();

export const machineViewSchema = z
  .object({
    kind: z.enum(["browser", "desktop"]),
    mode: z.enum(["observe", "control"]),
    space: z.enum(["1", "2"]).default("1"),
  })
  .strict()
  .refine((v) => v.kind === "browser" || v.space === "1");
export type MachineView = z.infer<typeof machineViewSchema>;

export const machineViewReleaseRequestSchema = z
  .object({
    handoff_id: idSchema.optional(),
  })
  .strict();
export type MachineViewReleaseRequest = z.infer<typeof machineViewReleaseRequestSchema>;

export const machineViewReleaseResponseSchema = z
  .object({
    released: z.literal(true),
    resumed_handoff_ids: z.array(idSchema).optional(),
  })
  .strict();
export type MachineViewReleaseResponse = z.infer<typeof machineViewReleaseResponseSchema>;

export const machineNodeSchema = z.object({
  auto_update: z.boolean().optional(),
  id: idSchema,
  is_default: z.boolean().optional(),
  role: machineRoleSchema.default("companion"),
  trust_mode: machineTrustModeSchema.default("confirm_high_risk"),
  capabilities: z.array(z.string()).optional(),
  protocol_version: z.number().int().optional(),
  name: z.string().min(1).max(64),
  enabled: z.boolean(),
  status: machineNodeStatusSchema,
  has_token: z.boolean(),
  masked_token: z.string().nullable(),
  workspace_root: z.string(),
  hostname: z.string().nullable(),
  platform: z.string().nullable(),
  node_version: z.string().nullable(),
  uptime_sec: z.number().nonnegative().nullable(),
  disk_free_mb: z.number().nonnegative().nullable(),
  last_heartbeat_at: isoTimestampSchema.nullable(),
  created_at: isoTimestampSchema,
  updated_at: isoTimestampSchema,
});
export type MachineNode = z.infer<typeof machineNodeSchema>;

export const machineNodeUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    workspace_root: z.string().trim().min(1).max(1024).optional(),
    rotate_token: z.boolean().optional(),
  })
  .strict();
export type MachineNodeUpdateRequest = z.infer<typeof machineNodeUpdateSchema>;

export const machineTokenRotateResponseSchema = z.object({
  node: machineNodeSchema,
  plain_token: z.string().min(16),
  ws_path: z.string().default("/api/machine/ws"),
});
export type MachineTokenRotateResponse = z.infer<typeof machineTokenRotateResponseSchema>;

export const machinePairingSchema = z.object({
  node: machineNodeSchema,
  pairing_code: z.string(),
  expires_at: isoTimestampSchema,
  ws_path: z.string(),
  install_sh_path:
    machineInstallationSchema.shape.install_sh_path.default("/api/machine/install.sh"),
  install_ps1_path: z.string().default("/api/machine/install.ps1"),
  bundle_sha256: z.string().optional(),
});
export type MachinePairing = z.infer<typeof machinePairingSchema>;
