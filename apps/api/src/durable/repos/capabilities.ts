import type {
  MachineNode,
  MachineNodeStatus,
  MachineRole,
  MachineTrustMode,
  McpServer,
  McpTransport,
  SkillItem,
} from "@shiguang/shared";
import { newId, toIso } from "@shiguang/shared";
import { maskSecret } from "../../lib/secrets";
import type { SqliteExecutor } from "../sqlite";
import { getConfigRow, setConfig } from "./settings";

/* ---------------------------------------------------------------- */
/* MCP Servers                                                       */
/* ---------------------------------------------------------------- */

export interface McpServerRow {
  id: string;
  name: string;
  url: string;
  transport: McpTransport;
  enabled: number;
  require_approval: number;
  allowed_tools_json: string;
  auth_header_enc: string | null;
  last_checked_at: number | null;
  last_status: "unknown" | "ok" | "error";
  last_error: string | null;
  tools_count: number;
  created_at: number;
  updated_at: number;
}

const parseStringArray = (raw: string): string[] => {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
};

export const mapMcpServer = (row: McpServerRow): McpServer => ({
  id: row.id,
  name: row.name,
  url: row.url,
  transport: row.transport,
  enabled: row.enabled === 1,
  require_approval: row.require_approval === 1,
  allowed_tools: parseStringArray(row.allowed_tools_json),
  has_auth_header: Boolean(row.auth_header_enc),
  masked_auth_header: row.auth_header_enc ? "****" : null,
  last_checked_at: toIso(row.last_checked_at),
  last_status: row.last_status,
  last_error: row.last_error,
  tools_count: Number(row.tools_count ?? 0),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

export const listMcpServerRows = async (db: SqliteExecutor): Promise<McpServerRow[]> =>
  db.all<McpServerRow>(`SELECT * FROM mcp_servers ORDER BY created_at ASC`);

export const getMcpServerRow = async (
  db: SqliteExecutor,
  id: string,
): Promise<McpServerRow | null> =>
  (await db.get<McpServerRow>(`SELECT * FROM mcp_servers WHERE id = ?`, id)) ?? null;

export const createMcpServerRow = async (
  db: SqliteExecutor,
  input: {
    name: string;
    url: string;
    transport: McpTransport;
    enabled: boolean;
    require_approval: boolean;
    allowed_tools: string[];
    auth_header_enc?: string | null;
  },
  now: number,
): Promise<McpServerRow> => {
  const id = newId("mcp");
  await db.run(
    `INSERT INTO mcp_servers
      (id, name, url, transport, enabled, require_approval, allowed_tools_json,
       auth_header_enc, last_checked_at, last_status, last_error, tools_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'unknown', NULL, 0, ?, ?)`,
    id,
    input.name,
    input.url,
    input.transport,
    input.enabled ? 1 : 0,
    input.require_approval ? 1 : 0,
    JSON.stringify(input.allowed_tools),
    input.auth_header_enc ?? null,
    now,
    now,
  );
  return (await getMcpServerRow(db, id))!;
};

export const updateMcpServerRow = async (
  db: SqliteExecutor,
  id: string,
  patch: {
    name?: string;
    url?: string;
    transport?: McpTransport;
    enabled?: boolean;
    require_approval?: boolean;
    allowed_tools?: string[];
    auth_header_enc?: string | null;
  },
  now: number,
): Promise<McpServerRow | null> => {
  const existing = await getMcpServerRow(db, id);
  if (!existing) return null;
  await db.run(
    `UPDATE mcp_servers
        SET name = ?, url = ?, transport = ?, enabled = ?, require_approval = ?,
            allowed_tools_json = ?, auth_header_enc = ?, updated_at = ?
      WHERE id = ?`,
    patch.name ?? existing.name,
    patch.url ?? existing.url,
    patch.transport ?? existing.transport,
    (patch.enabled ?? existing.enabled === 1) ? 1 : 0,
    (patch.require_approval ?? existing.require_approval === 1) ? 1 : 0,
    JSON.stringify(patch.allowed_tools ?? parseStringArray(existing.allowed_tools_json)),
    patch.auth_header_enc !== undefined ? patch.auth_header_enc : existing.auth_header_enc,
    now,
    id,
  );
  return getMcpServerRow(db, id);
};

export const recordMcpServerStatus = async (
  db: SqliteExecutor,
  id: string,
  status: "ok" | "error",
  toolsCount: number,
  error: string | null,
  now: number,
): Promise<void> => {
  await db.run(
    `UPDATE mcp_servers
        SET last_checked_at = ?, last_status = ?, tools_count = ?, last_error = ?, updated_at = ?
      WHERE id = ?`,
    now,
    status,
    toolsCount,
    error,
    now,
    id,
  );
};

export const deleteMcpServerRow = async (db: SqliteExecutor, id: string): Promise<boolean> =>
  (await db.runCounted(`DELETE FROM mcp_servers WHERE id = ?`, id)) > 0;

/* ---------------------------------------------------------------- */
/* Machine Nodes (Personal Linux VPS)                                */
/* ---------------------------------------------------------------- */

export const DEFAULT_MACHINE_NODE_ID = "vps-primary";

export interface MachineNodeRow {
  id: string;
  name: string;
  enabled: number;
  role?: MachineRole | null;
  trust_mode?: MachineTrustMode | null;
  token_hash: string;
  token_enc: string | null;
  workspace_root: string;
  status: MachineNodeStatus;
  hostname: string | null;
  platform: string | null;
  node_version: string | null;
  uptime_sec: number | null;
  disk_free_mb: number | null;
  last_heartbeat_at: number | null;
  created_at: number;
  updated_at: number;
}

export const mapMachineNode = (
  row: MachineNodeRow,
  maskedOverride?: string | null,
): MachineNode => ({
  id: row.id,
  name: row.name,
  enabled: row.enabled === 1,
  role: row.role === "primary" ? "primary" : "companion",
  trust_mode: row.trust_mode === "autonomous" ? "autonomous" : "confirm_high_risk",
  status: row.status,
  has_token: Boolean(row.token_hash),
  masked_token:
    maskedOverride !== undefined
      ? maskedOverride
      : row.token_enc
        ? "****"
        : row.token_hash
          ? maskSecret(row.token_hash)
          : null,
  workspace_root: row.workspace_root,
  hostname: row.hostname,
  platform: row.platform,
  node_version: row.node_version,
  uptime_sec: row.uptime_sec,
  disk_free_mb: row.disk_free_mb,
  last_heartbeat_at: toIso(row.last_heartbeat_at),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

export const getPrimaryMachineNodeRow = async (
  db: SqliteExecutor,
): Promise<MachineNodeRow | null> =>
  (await db.get<MachineNodeRow>(`SELECT * FROM machine_nodes ORDER BY created_at ASC LIMIT 1`)) ??
  null;

export const getMachineNodeByTokenHash = async (
  db: SqliteExecutor,
  tokenHash: string,
): Promise<MachineNodeRow | null> =>
  (await db.get<MachineNodeRow>(
    `SELECT * FROM machine_nodes WHERE token_hash = ? AND enabled = 1 LIMIT 1`,
    tokenHash,
  )) ?? null;

export const upsertPrimaryMachineNode = async (
  db: SqliteExecutor,
  input: {
    id?: string;
    name?: string;
    enabled?: boolean;
    tokenHash?: string;
    tokenEnc?: string | null;
    workspaceRoot?: string;
  },
  now: number,
): Promise<MachineNodeRow> => {
  const existing = await getPrimaryMachineNodeRow(db);
  if (existing) {
    await db.run(
      `UPDATE machine_nodes
          SET name = ?, enabled = ?, token_hash = ?, token_enc = ?, workspace_root = ?, updated_at = ?
        WHERE id = ?`,
      input.name ?? existing.name,
      (input.enabled ?? existing.enabled === 1) ? 1 : 0,
      input.tokenHash ?? existing.token_hash,
      input.tokenEnc !== undefined ? input.tokenEnc : existing.token_enc,
      input.workspaceRoot ?? existing.workspace_root,
      now,
      existing.id,
    );
    return (await getPrimaryMachineNodeRow(db))!;
  }
  const id = input.id ?? DEFAULT_MACHINE_NODE_ID;
  await db.run(
    `INSERT INTO machine_nodes
      (id, name, enabled, token_hash, token_enc, workspace_root, status,
       hostname, platform, node_version, uptime_sec, disk_free_mb, last_heartbeat_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'offline', NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    id,
    input.name ?? "My VPS",
    (input.enabled ?? true) ? 1 : 0,
    input.tokenHash ?? "",
    input.tokenEnc ?? null,
    input.workspaceRoot ?? "/opt/shiguang-machine/workspace",
    now,
    now,
  );
  return (await getPrimaryMachineNodeRow(db))!;
};

export const updateMachineTelemetry = async (
  db: SqliteExecutor,
  id: string,
  telemetry: {
    status: MachineNodeStatus;
    hostname?: string | null;
    platform?: string | null;
    nodeVersion?: string | null;
    workspaceRoot?: string | null;
    uptimeSec?: number | null;
    diskFreeMb?: number | null;
    lastHeartbeatAt?: number | null;
  },
  now: number,
): Promise<MachineNodeRow | null> => {
  const existing = await db.get<MachineNodeRow>(`SELECT * FROM machine_nodes WHERE id = ?`, id);
  if (!existing) return null;
  await db.run(
    `UPDATE machine_nodes
        SET status = ?,
            hostname = COALESCE(?, hostname),
            platform = COALESCE(?, platform),
            node_version = COALESCE(?, node_version),
            workspace_root = COALESCE(?, workspace_root),
            uptime_sec = COALESCE(?, uptime_sec),
            disk_free_mb = COALESCE(?, disk_free_mb),
            last_heartbeat_at = COALESCE(?, last_heartbeat_at),
            updated_at = ?
      WHERE id = ?`,
    telemetry.status,
    telemetry.hostname ?? null,
    telemetry.platform ?? null,
    telemetry.nodeVersion ?? null,
    telemetry.workspaceRoot ?? null,
    telemetry.uptimeSec ?? null,
    telemetry.diskFreeMb ?? null,
    telemetry.lastHeartbeatAt ?? null,
    now,
    id,
  );
  return (await db.get<MachineNodeRow>(`SELECT * FROM machine_nodes WHERE id = ?`, id)) ?? null;
};

/* ---------------------------------------------------------------- */
/* Skills Catalog (builtin + optional memory skills/ folder)         */
/* ---------------------------------------------------------------- */

const BUILTIN_SKILLS: ReadonlyArray<Omit<SkillItem, "enabled" | "updated_at">> = [
  {
    id: "research-brief",
    name: "深度调研与简报",
    path: "builtin/research-brief.md",
    description: "联网检索多源信息，交叉核验并输出精炼 Markdown 产出物。",
    source: "builtin",
  },
  {
    id: "vps-ops",
    name: "个人 VPS 安全运维",
    path: "builtin/vps-ops.md",
    description: "在工作区内编写脚本、检查日志与环境，高危变更触发人工审批。",
    source: "builtin",
  },
  {
    id: "artifact-delivery",
    name: "原子产出物交付",
    path: "builtin/artifact-delivery.md",
    description: "将工作区草稿显式原子发布为带版本号的 Artifacts。",
    source: "builtin",
  },
];

const SKILLS_STATE_KEY = "skills_enabled_map";

const readSkillsState = async (db: SqliteExecutor): Promise<Record<string, boolean>> => {
  const row = await getConfigRow(db, SKILLS_STATE_KEY);
  if (!row) return {};
  try {
    return JSON.parse(row.value_json) as Record<string, boolean>;
  } catch {
    return {};
  }
};

export const listSkills = async (db: SqliteExecutor, now: number): Promise<SkillItem[]> => {
  const state = await readSkillsState(db);
  const builtins: SkillItem[] = BUILTIN_SKILLS.map((item) => ({
    ...item,
    enabled: state[item.id] ?? true,
    updated_at: toIso(now)!,
  }));
  const memorySkills = await db.all<{ path: string; title: string; updated_at: number }>(
    `SELECT path, title, updated_at FROM memory_files WHERE folder = 'skills' ORDER BY path ASC`,
  );
  const custom: SkillItem[] = memorySkills.map((row) => {
    const id = `mem:${row.path}`;
    return {
      id,
      name: row.title,
      path: row.path,
      description: `自定义记忆技能（${row.path}）`,
      enabled: state[id] ?? true,
      source: "memory",
      updated_at: toIso(row.updated_at)!,
    };
  });
  return [...builtins, ...custom];
};

export const setSkillEnabled = async (
  db: SqliteExecutor,
  skillId: string,
  enabled: boolean,
  now: number,
): Promise<SkillItem | null> => {
  const current = await listSkills(db, now);
  const target = current.find((s) => s.id === skillId);
  if (!target) return null;
  const state = await readSkillsState(db);
  state[skillId] = enabled;
  await setConfig(db, SKILLS_STATE_KEY, JSON.stringify(state), false, now);
  return { ...target, enabled, updated_at: toIso(now)! };
};
