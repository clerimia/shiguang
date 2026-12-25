import {
  defaultTrustModeForRole,
  newId,
  type MachineNode,
  type MachinePairing,
  type MachinePatch,
  type MachineRole,
  type MachineTrustMode,
} from "@shiguang/shared";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { sha256Hex } from "../../lib/secrets";
import type { SqliteDatabase, SqliteExecutor } from "../sqlite";
import { DEFAULT_MACHINE_NODE_ID, mapMachineNode, type MachineNodeRow } from "./capabilities";
import { getSetting, setSetting } from "./settings";

const DEFAULT_ID = "default_machine_id";
const WS_PATH = "/api/machine/ws";
const deviceToken = () =>
  `sgm_${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
const readNode = async (db: SqliteExecutor, id: string) => {
  const row = await db.get<MachineNodeRow>("SELECT * FROM machine_nodes WHERE id = ?", id);
  if (!row) throw notFound("电脑不存在");
  return row;
};
const checkName = async (db: SqliteExecutor, name: string, id: string) => {
  if (/\p{Cc}/u.test(name)) throw badRequest("电脑名称不能包含控制字符");
  if (
    await db.get("SELECT id FROM machine_nodes WHERE name = ? COLLATE NOCASE AND id <> ?", name, id)
  ) {
    throw conflict("电脑名称已存在");
  }
};
const insertNode = async (
  db: SqliteExecutor,
  id: string,
  name: string,
  hash: string,
  now: number,
  opts?: { role?: MachineRole; trust_mode?: MachineTrustMode },
) => {
  await checkName(db, name, id);
  const role: MachineRole = opts?.role ?? "companion";
  const trustMode: MachineTrustMode = opts?.trust_mode ?? defaultTrustModeForRole(role);
  if (role === "primary") {
    await db.run(
      "UPDATE machine_nodes SET role = 'companion', updated_at = ? WHERE role = 'primary' AND id <> ?",
      now,
      id,
    );
  }
  await db.run(
    "INSERT INTO machine_nodes (id,name,role,trust_mode,token_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    id,
    name,
    role,
    trustMode,
    hash,
    now,
    now,
  );
  if (role === "primary" || !(await getSetting(db, DEFAULT_ID))) {
    await setSetting(db, DEFAULT_ID, id, now);
  }
};

/** Seed an existing v1 installation once. Revocation must survive a cold start. */
export const bootstrapMachines = async (
  db: SqliteDatabase,
  envToken: string | undefined,
  now: number,
) => {
  if (await getSetting(db, "machines_initialized")) return;
  const hash = envToken?.trim() ? await sha256Hex(envToken.trim()) : null;
  await db.transaction(async (tx) => {
    const first = await tx.get<{ id: string }>(
      "SELECT id FROM machine_nodes ORDER BY created_at,id LIMIT 1",
    );
    if (first) await setSetting(tx, DEFAULT_ID, first.id, now);
    else if (hash) await insertNode(tx, DEFAULT_MACHINE_NODE_ID, "My VPS", hash, now);
    await setSetting(tx, "machines_initialized", true, now);
  });
};

export const listMachines = async (db: SqliteExecutor): Promise<MachineNode[]> => {
  const id = await getSetting(db, DEFAULT_ID);
  const rows = await db.all<MachineNodeRow>("SELECT * FROM machine_nodes ORDER BY created_at,id");
  return rows.map((row) => ({
    ...mapMachineNode(row, row.token_hash ? "****" : null),
    is_default: row.id === id,
  }));
};

export const issuePairing = async (
  db: SqliteDatabase,
  target: { name: string; role?: MachineRole; trust_mode?: MachineTrustMode } | { id: string },
  now: number,
  options?: { bundleSha256?: string },
): Promise<MachinePairing> => {
  const code = `pair_${crypto.randomUUID().replaceAll("-", "")}`;
  const hash = await sha256Hex(code);
  const expires = now + 10 * 60_000;
  return db.transaction(async (tx) => {
    const id = "id" in target ? target.id : newId("mach");
    if ("name" in target) {
      await insertNode(tx, id, target.name, "", now, {
        ...(target.role ? { role: target.role } : {}),
        ...(target.trust_mode ? { trust_mode: target.trust_mode } : {}),
      });
    }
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
      node: {
        ...mapMachineNode(node, node.token_hash ? "****" : null),
        is_default: id === (await getSetting(tx, DEFAULT_ID)),
      },
      pairing_code: code,
      expires_at: new Date(expires).toISOString(),
      ws_path: WS_PATH,
      install_sh_path: "/api/machine/install.sh",
      install_ps1_path: "/api/machine/install.ps1",
      ...(options?.bundleSha256 ? { bundle_sha256: options.bundleSha256 } : {}),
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

export const redeemPairing = async (db: SqliteDatabase, code: string, now: number) => {
  const token = deviceToken();
  const [hash, tokenHash] = await Promise.all([sha256Hex(code), sha256Hex(token)]);
  return db.transaction(async (tx) => {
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

export const rotateToken = async (db: SqliteDatabase, target: string | undefined, now: number) => {
  const plain_token = deviceToken();
  const hash = await sha256Hex(plain_token);
  const id = await db.transaction(async (tx) => {
    const current = target ?? (await getSetting(tx, DEFAULT_ID));
    if (current) {
      await readNode(tx, current);
      await replaceToken(tx, current, hash, now);
      return current;
    }
    const created = newId("mach");
    await insertNode(tx, created, "My VPS", hash, now);
    return created;
  });
  return { id, plain_token, ws_path: WS_PATH };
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
    if ((patch.is_default || patch.role === "primary") && !enabled) {
      throw badRequest("停用的电脑不能设为默认");
    }
    const currentRole: MachineRole = row.role === "primary" ? "primary" : "companion";
    const nextRole: MachineRole = patch.role ?? currentRole;
    const currentTrust: MachineTrustMode =
      row.trust_mode === "autonomous" ? "autonomous" : "confirm_high_risk";
    const nextTrust: MachineTrustMode =
      patch.trust_mode ??
      (patch.role !== undefined && patch.role !== currentRole
        ? defaultTrustModeForRole(patch.role)
        : currentTrust);
    if (patch.role === "primary") {
      await tx.run(
        "UPDATE machine_nodes SET role = 'companion', updated_at = ? WHERE role = 'primary' AND id <> ?",
        now,
        id,
      );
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
    if (patch.is_default || patch.role === "primary") await setSetting(tx, DEFAULT_ID, id, now);
  });

export const removeMachine = (db: SqliteDatabase, id: string, now: number) =>
  db.transaction(async (tx) => {
    await readNode(tx, id);
    await tx.run("DELETE FROM machine_pairings WHERE node_id=?", id);
    await tx.run("DELETE FROM machine_nodes WHERE id=?", id);
    if ((await getSetting(tx, DEFAULT_ID)) === id) {
      const next = await tx.get<{ id: string }>(
        "SELECT id FROM machine_nodes ORDER BY enabled DESC,created_at,id LIMIT 1",
      );
      await setSetting(tx, DEFAULT_ID, next?.id ?? "", now);
    }
  });
