import { DurableObject } from "cloudflare:workers";
import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { nanoid } from "nanoid";
import {
  toIso,
  type InviteMemberRequest,
  type Member,
  type MemberPreferences,
  type UpdateMemberRequest,
} from "@shiguang/shared";
import type { Env } from "../env";
import type { SqliteExecutor } from "./sqlite";
import type { HouseholdConfig } from "../services/runtime-config";

type MemberRow = Omit<
  Member,
  "care_visible" | "allow_external_tools" | "created_at" | "updated_at"
> & {
  care_visible: number;
  allow_external_tools: number;
  created_at: number;
  updated_at: number;
  session_version: number;
};

const publicMember = ({ session_version: _version, ...row }: MemberRow): Member => ({
  ...row,
  care_visible: Boolean(row.care_visible),
  allow_external_tools: Boolean(row.allow_external_tools),
  created_at: toIso(row.created_at)!,
  updated_at: toIso(row.updated_at)!,
});

const migrate = async (db: SqliteExecutor) => {
  await db.exec(`CREATE TABLE IF NOT EXISTS household_config (
    key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('admin','member')),
    ui_density TEXT NOT NULL, font_scale TEXT NOT NULL,
    care_visible INTEGER NOT NULL DEFAULT 1, allow_external_tools INTEGER NOT NULL DEFAULT 0,
    daily_token_limit INTEGER, session_version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK(status IN ('invited','active','disabled')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS invites (
    member_id TEXT PRIMARY KEY REFERENCES members(id), created_by TEXT NOT NULL,
    invite_url TEXT NOT NULL, created_at INTEGER NOT NULL, accepted_at INTEGER
  )`);
};

const byId = (db: SqliteExecutor, id: string) =>
  db.get<MemberRow>(`SELECT * FROM members WHERE id = ?`, id);

export class HouseholdRegistry extends DurableObject<Env> {
  private readonly db: DurableObjectSqliteDatabase;
  private readonly configCache = new Map<
    keyof HouseholdConfig,
    { value: string | null; expires: number }
  >();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new DurableObjectSqliteDatabase(ctx.storage);
    void ctx.blockConcurrencyWhile(() => migrate(this.db));
  }

  // Cache ciphertext only on the single writer, so even warm hubs see the next write.
  async readConfig(key: keyof HouseholdConfig) {
    const cached = this.configCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const row = await this.db.get<{ value_json: string }>(
      "SELECT value_json FROM household_config WHERE key=?",
      key,
    );
    const value = row?.value_json ?? null;
    this.configCache.set(key, { value, expires: Date.now() + 5000 });
    return value;
  }

  async writeConfig(
    key: keyof HouseholdConfig,
    previous: string | null,
    config: HouseholdConfig[keyof HouseholdConfig],
  ) {
    const changed = await this.db.runCounted(
      `INSERT INTO household_config(key,value_json,updated_at) VALUES(?,?,?)
       ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at
       WHERE household_config.value_json IS ?`,
      key,
      JSON.stringify(config),
      Date.now(),
      previous,
    );
    this.configCache.delete(key);
    return changed > 0;
  }

  // The deployment configuration seeds the first administrator only. Changing
  // ADMIN_EMAIL later must never promote a second account.
  async loginCandidate(adminEmail: string, email?: string) {
    return this.db.transaction(async (tx) => {
      let admin = await tx.get<MemberRow>(`SELECT * FROM members WHERE role = 'admin'`);
      if (!admin) {
        const now = Date.now();
        admin = await tx.get<MemberRow>(
          `INSERT INTO members (id,email,display_name,role,ui_density,font_scale,allow_external_tools,status,created_at,updated_at)
           VALUES (?,?,'管理员','admin','standard','normal',1,'invited',?,?) RETURNING *`,
          `u_${nanoid()}`,
          adminEmail,
          now,
          now,
        );
      }
      const row =
        email === undefined
          ? admin
          : await tx.get<MemberRow>(`SELECT * FROM members WHERE email = ?`, email);
      return row && row.status !== "disabled" ? { id: row.id, ver: row.session_version } : null;
    });
  }

  async activate(id: string, ver: number) {
    return this.db.transaction(async (tx) => {
      const row = await byId(tx, id);
      if (!row || row.status === "disabled" || row.session_version !== ver) return null;
      const activatedNow = row.status === "invited";
      if (activatedNow) {
        const now = Date.now();
        await tx.run(`UPDATE members SET status = 'active', updated_at = ? WHERE id = ?`, now, id);
        await tx.run(`UPDATE invites SET accepted_at = ? WHERE member_id = ?`, now, id);
      }
      return { id, ver, role: row.role, ui_density: row.ui_density, activatedNow };
    });
  }

  async adminDisplayName(): Promise<string | null> {
    const row = await this.db.get<{ display_name: string }>(
      `SELECT display_name FROM members WHERE role = 'admin' LIMIT 1`,
    );
    return row?.display_name ?? null;
  }

  async authorize(id: string, ver: number, careId?: string) {
    const caller = await byId(this.db, id);
    if (!caller || caller.status !== "active" || caller.session_version !== ver) return null;
    if (careId !== undefined) {
      if (caller.role !== "admin" || careId === id) return false;
      const target = await byId(this.db, careId);
      if (!target || target.status !== "active" || !target.care_visible) return false;
    }
    return publicMember(caller);
  }

  async externalToolsEnabled(hubId: string) {
    const allowed = await this.db.all<{ id: string }>(
      `SELECT id FROM members WHERE status='active' AND allow_external_tools=1`,
    );
    return allowed.some(({ id }) => this.env.USER_HUB.idFromName(id).toString() === hubId);
  }

  async dailyTokenLimit(memberId: string): Promise<number | null | undefined> {
    const row = await byId(this.db, memberId);
    return row?.status === "active" ? row.daily_token_limit : undefined;
  }

  async dailyTokenLimitForHub(hubId: string): Promise<number | null | undefined> {
    const rows = await this.db.all<MemberRow>(`SELECT * FROM members WHERE status = 'active'`);
    const row = rows.find(({ id }) => this.env.USER_HUB.idFromName(id).toString() === hubId);
    return row?.daily_token_limit;
  }

  async displayNameForHub(hubId: string, rename?: { previous: string; name: string }) {
    return this.db.transaction(async (tx) => {
      const rows = await tx.all<MemberRow>(`SELECT * FROM members WHERE status = 'active'`);
      const row = rows.find(({ id }) => this.env.USER_HUB.idFromName(id).toString() === hubId);
      if (!row) return undefined;
      if (rename && row.display_name === rename.previous) {
        await tx.run(
          "UPDATE members SET display_name=?, updated_at=? WHERE id=?",
          rename.name,
          Date.now(),
          row.id,
        );
        row.display_name = rename.name;
      }
      return row.display_name;
    });
  }

  async listMembers() {
    return (await this.db.all<MemberRow>(`SELECT * FROM members ORDER BY created_at, rowid`)).map(
      publicMember,
    );
  }

  async invite(createdBy: string, input: InviteMemberRequest) {
    return this.db.transaction(async (tx) => {
      const now = Date.now();
      const row = await tx.get<MemberRow>(
        `INSERT INTO members (id,email,display_name,role,ui_density,font_scale,daily_token_limit,status,created_at,updated_at)
         VALUES (?,?,?,'member',?,?,?,'invited',?,?) ON CONFLICT(email) DO NOTHING RETURNING *`,
        `u_${nanoid()}`,
        input.email,
        input.display_name ?? input.email.split("@")[0]!.slice(0, 40),
        input.ui_density ?? "simple",
        input.font_scale ?? "large",
        input.daily_token_limit ?? null,
        now,
        now,
      );
      if (!row) return null;
      const invite_url = `/login?email=${encodeURIComponent(row.email)}`;
      await tx.run(
        `INSERT INTO invites (member_id,created_by,invite_url,created_at) VALUES (?,?,?,?)`,
        row.id,
        createdBy,
        invite_url,
        now,
      );
      return { member: publicMember(row), invite_url };
    });
  }

  async update(id: string, input: UpdateMemberRequest & MemberPreferences) {
    return this.db.transaction(async (tx) => {
      const row = await byId(tx, id);
      if (!row) return null;
      if (input.status === "disabled" && row.role === "admin") return false;
      let status = input.status ?? row.status;
      if (input.status === "active") {
        const invite = await tx.get<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM invites WHERE member_id = ?`,
          id,
        );
        if (invite?.accepted_at === null) status = "invited";
      }
      const updated = await tx.get<MemberRow>(
        `UPDATE members SET display_name=?, ui_density=?, font_scale=?, care_visible=?, daily_token_limit=?,
          status=?, session_version=session_version+?, updated_at=? WHERE id=? RETURNING *`,
        input.display_name ?? row.display_name,
        input.ui_density ?? row.ui_density,
        input.font_scale ?? row.font_scale,
        Number(input.care_visible ?? row.care_visible),
        input.daily_token_limit === undefined ? row.daily_token_limit : input.daily_token_limit,
        status,
        Number(status === "disabled" && row.status !== status),
        Date.now(),
        id,
      );
      return publicMember(updated!);
    });
  }

  async revoke(id: string) {
    const row = await this.db.get(
      `UPDATE members SET session_version=session_version+1, updated_at=? WHERE id=? RETURNING id`,
      Date.now(),
      id,
    );
    return Boolean(row);
  }
}

export const getRegistry = (env: Env) => env.HOUSEHOLD_REGISTRY.getByName("household");
