import {
  defaultTrustModeForRole,
  newId,
  type MachineInstallation,
  type MachineInstallationCreate,
  type MachineInstallationStatus,
  type MachineInstallationProgress,
  type MachineNode,
  type MachinePairing,
  type MachinePatch,
  type MachineRole,
} from "@shiguang/shared";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { sha256Hex } from "../../lib/secrets";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";
import { DEFAULT_MACHINE_NODE_ID, mapMachineNode, type MachineNodeRow } from "./capabilities";
import { getSetting, setSetting } from "./settings";

const WS_PATH = "/api/machine/ws";
const deviceToken = () =>
  `sgm_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
const readNode = async (db: SqliteExecutor, id: string) => {
  const row = await db.get<MachineNodeRow>("SELECT * FROM machine_nodes WHERE id = ?", id);
  if (!row) throw notFound("电脑不存在");
  return row;
};
const otherNames = async (db: SqliteExecutor, id: string) => {
  const rows = await db.all<{ name: string }>("SELECT name FROM machine_nodes WHERE id <> ?", id);
  return new Set(rows.map(({ name }) => name.toLowerCase()));
};
const checkName = async (db: SqliteExecutor, name: string, id: string) => {
  if (/\p{Cc}/u.test(name)) throw badRequest("电脑名称不能包含控制字符");
  if ((await otherNames(db, id)).has(name.toLowerCase())) throw conflict("电脑名称已存在");
};

const invalidatePendingHomes = (db: SqliteExecutor, now: number) =>
  db.run(
    `UPDATE machine_installations SET stage='failed',code_hash=NULL,error='已有专属电脑，请先添加服务器再切换'
    WHERE role='primary' AND code_hash IS NOT NULL AND expires_at>?`,
    now,
  );

const insertNode = async (
  db: SqliteExecutor,
  id: string,
  hostname: string,
  hash: string,
  now: number,
  role: MachineRole,
) => {
  const names = await otherNames(db, id);
  let name: string;
  let index = 1;
  do {
    const suffix = index === 1 ? "" : `-${index}`;
    name =
      hostname
        .slice(0, 64 - suffix.length)
        .replace(/[\uD800-\uDBFF]$/, "")
        .trimEnd() + suffix;
    index++;
  } while (names.has(name.toLowerCase()));
  await db.run(
    "INSERT INTO machine_nodes (id,name,role,trust_mode,token_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    id,
    name,
    role,
    defaultTrustModeForRole(role),
    hash,
    now,
    now,
  );
};

/** Seed the environment token only once so revocation survives cold starts. */
export const bootstrapMachines = async (
  db: SqliteDatabase,
  envToken: string | undefined,
  now: number,
) => {
  if (await getSetting(db, "machines_initialized")) return;
  const hash = envToken?.trim() ? await sha256Hex(envToken.trim()) : null;
  await db.transaction(async (tx) => {
    if (hash && !(await tx.get("SELECT id FROM machine_nodes LIMIT 1")))
      await insertNode(tx, DEFAULT_MACHINE_NODE_ID, "My VPS", hash, now, "primary");
    await setSetting(tx, "machines_initialized", true, now);
  });
};

export const listMachines = async (db: SqliteExecutor): Promise<MachineNode[]> => {
  const rows = await db.all<MachineNodeRow>("SELECT * FROM machine_nodes ORDER BY created_at,id");
  return rows.map(mapMachineNode);
};

const pairingCode = () => `pair_${crypto.randomUUID().replaceAll("-", "")}`;
const PAIRING_TTL = 10 * 60_000;

type InstallationRow = Omit<MachineInstallationStatus, "expires_at"> & { expires_at: number };

export async function createInstallation(
  db: SqliteDatabase,
  { role }: MachineInstallationCreate,
  now: number,
  install_sh_path: MachineInstallation["install_sh_path"],
): Promise<MachineInstallation> {
  const id = newId("install");
  const pairing_code = pairingCode();
  const hash = await sha256Hex(pairing_code);
  const expires = now + PAIRING_TTL;
  await db.transaction(async (tx) => {
    if (role === "primary" && (await tx.get("SELECT id FROM machine_nodes WHERE role='primary'"))) {
      throw conflict("已有专属电脑，请先添加服务器再切换");
    }
    // Retain recent terminal states for the polling UI without keeping a permanent history.
    await tx.run("DELETE FROM machine_installations WHERE expires_at <= ?", now - 86_400_000);
    await tx.run(
      "INSERT INTO machine_installations (id,role,code_hash,expires_at) VALUES (?,?,?,?)",
      id,
      role,
      hash,
      expires,
    );
  });
  return {
    id,
    role,
    pairing_code,
    install_sh_path,
    expires_at: new Date(expires).toISOString(),
    stage: "waiting",
    node_id: null,
    error: null,
  };
}

export async function installationStatus(
  db: SqliteExecutor,
  id: string,
  now: number,
): Promise<MachineInstallationStatus> {
  const row = await db.get<InstallationRow>(
    "SELECT id,role,stage,node_id,expires_at,error FROM machine_installations WHERE id=?",
    id,
  );
  if (!row) throw notFound("安装会话不存在");
  if (row.expires_at <= now && !row.node_id && row.stage !== "failed") row.stage = "expired";
  return { ...row, expires_at: new Date(row.expires_at).toISOString() };
}

const stages = ["waiting", "checking", "downloading", "verifying", "failed"];

export async function reportProgress(
  db: SqliteDatabase,
  { pairing_code, stage }: MachineInstallationProgress,
  now: number,
) {
  const hash = await sha256Hex(pairing_code);
  return db.transaction(async (tx) => {
    const row = await tx.get<{ stage: string }>(
      "SELECT stage FROM machine_installations WHERE code_hash=? AND expires_at>?",
      hash,
      now,
    );
    if (!row || stages.indexOf(stage) < stages.indexOf(row.stage)) return false;
    if (stage === "failed") {
      const reason =
        row.stage === "checking"
          ? "系统环境检查失败"
          : row.stage === "downloading"
            ? "安装包下载失败"
            : row.stage === "verifying"
              ? "安装包校验或配对失败"
              : "安装失败";
      await tx.run(
        "UPDATE machine_installations SET stage='failed', error=?, code_hash=NULL WHERE code_hash=?",
        `${reason}，请查看目标机终端`,
        hash,
      );
    } else if (stage !== row.stage) {
      await tx.run("UPDATE machine_installations SET stage=? WHERE code_hash=?", stage, hash);
    }
    return true;
  });
}

export const issuePairing = async (
  db: SqliteDatabase,
  id: string,
  now: number,
  options: { bundleSha256: string; installShPath: MachineInstallation["install_sh_path"] },
): Promise<MachinePairing> => {
  const code = pairingCode();
  const hash = await sha256Hex(code);
  const expires = now + PAIRING_TTL;
  return db.transaction(async (tx) => {
    const node = await readNode(tx, id);
    if (!node.enabled) throw conflict("请先启用电脑");
    await tx.run("DELETE FROM machine_pairings WHERE expires_at <= ?", now);
    await tx.run(
      `INSERT INTO machine_pairings (node_id,code_hash,expires_at) VALUES (?,?,?)
      ON CONFLICT(node_id) DO UPDATE SET code_hash=excluded.code_hash,expires_at=excluded.expires_at`,
      id,
      hash,
      expires,
    );
    return {
      node: mapMachineNode(node),
      pairing_code: code,
      expires_at: new Date(expires).toISOString(),
      ws_path: WS_PATH,
      install_sh_path: options.installShPath,
      install_ps1_path: "/api/machine/install.ps1",
      bundle_sha256: options.bundleSha256,
    };
  });
};

const replaceToken = async (db: SqliteExecutor, id: string, hash: string, now: number) => {
  await db.run("DELETE FROM machine_pairings WHERE node_id = ?", id);
  await db.run(
    "UPDATE machine_nodes SET token_hash=?,token_enc=NULL,status='offline',updated_at=? WHERE id=?",
    hash,
    now,
    id,
  );
};

export const redeemPairing = async (
  db: SqliteDatabase,
  code: string,
  now: number,
  hostname?: string,
) => {
  const token = deviceToken();
  const [hash, tokenHash] = await Promise.all([sha256Hex(code), sha256Hex(token)]);
  return db.transaction(async (tx) => {
    const installation = await tx.get<Pick<InstallationRow, "id" | "role">>(
      "SELECT id,role FROM machine_installations WHERE code_hash=? AND expires_at>?",
      hash,
      now,
    );
    if (installation) {
      const { role, id } = installation;
      if (
        role === "primary" &&
        (await tx.get("SELECT id FROM machine_nodes WHERE role='primary'"))
      ) {
        await invalidatePendingHomes(tx, now);
        return null;
      }
      const node_id = newId("mach");
      await insertNode(
        tx,
        node_id,
        hostname ?? (role === "primary" ? "Home" : "Server"),
        tokenHash,
        now,
        role,
      );
      await tx.run(
        "UPDATE machine_installations SET stage='paired',code_hash=NULL,node_id=? WHERE id=?",
        node_id,
        id,
      );
      if (role === "primary") await invalidatePendingHomes(tx, now);
      return { node_id, token, ws_path: WS_PATH };
    }
    const match = await tx.get<{ node_id: string }>(
      `SELECT p.node_id FROM machine_pairings p JOIN machine_nodes m ON m.id=p.node_id
      WHERE p.code_hash=? AND p.expires_at>? AND m.enabled=1`,
      hash,
      now,
    );
    if (!match) return null;
    await replaceToken(tx, match.node_id, tokenHash, now);
    return { node_id: match.node_id, token, ws_path: WS_PATH };
  });
};

export const rotateToken = async (db: SqliteDatabase, id: string, now: number) => {
  const plain_token = deviceToken();
  const hash = await sha256Hex(plain_token);
  await db.transaction(async (tx) => {
    await readNode(tx, id);
    await replaceToken(tx, id, hash, now);
  });
  return { plain_token, ws_path: WS_PATH };
};

export const patchMachine = (
  db: SqliteDatabase,
  id: string,
  patch: MachinePatch & { workspace_root?: string },
  now: number,
) =>
  db.transaction(async (tx) => {
    const row = await readNode(tx, id);
    if (patch.name) await checkName(tx, patch.name, id);
    const enabled = patch.enabled ?? Boolean(row.enabled);
    if (patch.is_default !== undefined) throw badRequest("请通过角色切换专属电脑");
    const currentRole = row.role ?? "companion";
    const nextRole = patch.role ?? currentRole;
    const changed = nextRole !== currentRole;
    if (changed && (currentRole === "companion" || nextRole === "companion")) {
      throw badRequest("个人设备不能直接切换角色");
    }
    const nextTrust = changed
      ? defaultTrustModeForRole(nextRole)
      : (patch.trust_mode ?? row.trust_mode ?? defaultTrustModeForRole(nextRole));
    if (changed && nextRole === "primary") {
      if (!enabled) throw badRequest("请先启用电脑");
      await tx.run(
        "UPDATE machine_nodes SET role='server', trust_mode='confirm_high_risk', updated_at=? WHERE role='primary'",
        now,
      );
      await invalidatePendingHomes(tx, now);
    }
    await tx.run(
      `UPDATE machine_nodes SET name=?,enabled=?,role=?,trust_mode=?,workspace_root=?,updated_at=? WHERE id=?`,
      patch.name ?? row.name,
      enabled ? 1 : 0,
      nextRole,
      nextTrust,
      patch.workspace_root ?? row.workspace_root,
      now,
      id,
    );
    if (!enabled) await tx.run("DELETE FROM machine_pairings WHERE node_id=?", id);
  });

export const removeMachine = (db: SqliteDatabase, id: string) =>
  db.transaction(async (tx) => {
    await readNode(tx, id);
    await tx.run("DELETE FROM machine_pairings WHERE node_id=?", id);
    await tx.run("DELETE FROM machine_nodes WHERE id=?", id);
    await tx.run("DELETE FROM machine_installations WHERE node_id=?", id);
  });
