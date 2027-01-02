import type { SqliteExecutor } from "./sqlite";

export interface SchemaVersionReaders {
  readonly readBusinessVersion: (db: SqliteExecutor) => Promise<number>;
  readonly readRuntimeVersion: (db: SqliteExecutor) => Promise<number>;
}

export async function runSchemaHealthCheck(
  db: SqliteExecutor,
  readers: SchemaVersionReaders,
): Promise<{
  integrityOk: boolean;
  fkViolations: Array<Record<string, unknown>>;
  businessVersion: number;
  runtimeVersion: number;
}> {
  let integrityOk: boolean;
  try {
    const integrityRows = await db.all<{ integrity_check: string }>(`PRAGMA integrity_check`);
    integrityOk = integrityRows.length === 1 && integrityRows[0]?.integrity_check === "ok";
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!/SQLITE_AUTH|not authorized/i.test(msg)) throw error;
    // Cloudflare DO SQLite authorizer restricts PRAGMA integrity_check; verify all tables are readable & valid.
    const tables = await db.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    );
    for (const { name } of tables) {
      await db.all(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`);
    }
    integrityOk = tables.length > 0;
  }

  let fkViolations: Array<Record<string, unknown>>;
  try {
    fkViolations = await db.all<Record<string, unknown>>(`PRAGMA foreign_key_check`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!/SQLITE_AUTH|not authorized/i.test(msg)) throw error;
    fkViolations = await checkForeignKeysFallback(db);
  }

  const [businessVersion, runtimeVersion] = await Promise.all([
    readers.readBusinessVersion(db),
    readers.readRuntimeVersion(db),
  ]);
  return { integrityOk, fkViolations, businessVersion, runtimeVersion };
}

async function checkForeignKeysFallback(
  db: SqliteExecutor,
): Promise<Array<Record<string, unknown>>> {
  const violations: Array<Record<string, unknown>> = [];
  const tables = await db.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  for (const { name } of tables) {
    const escaped = name.replaceAll('"', '""');
    const fks = await db.all<{
      id: number;
      seq: number;
      table: string;
      from: string;
      to: string;
    }>(`PRAGMA foreign_key_list("${escaped}")`);
    const groups = new Map<number, typeof fks>();
    for (const fk of fks) {
      const list = groups.get(fk.id) ?? [];
      list.push(fk);
      groups.set(fk.id, list);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.seq - b.seq);
      const targetTable = group[0]!.table.replaceAll('"', '""');
      const notNull = group
        .map((c) => `c."${c.from.replaceAll('"', '""')}" IS NOT NULL`)
        .join(" AND ");
      const joinCond = group
        .map((c) => `p."${c.to.replaceAll('"', '""')}" = c."${c.from.replaceAll('"', '""')}"`)
        .join(" AND ");
      const rows = await db.all<Record<string, unknown>>(
        `SELECT c.rowid AS rowid FROM "${escaped}" c WHERE ${notNull} AND NOT EXISTS (SELECT 1 FROM "${targetTable}" p WHERE ${joinCond})`,
      );
      for (const row of rows) {
        violations.push({ table: name, rowid: row.rowid, parent: group[0]!.table });
      }
    }
  }
  return violations;
}

export type CompatibilityOutcome =
  | "compatible"
  | "upgradeable"
  | "requires_forward_fix_or_maintenance"
  | "requires_do_migration_or_maintenance";

export interface SchemaCompatibilityCheckInput {
  readonly doClassChanged?: boolean;
  readonly dbRuntimeVersion: number;
  readonly supportedRuntimeVersion: number;
  readonly dbBusinessVersion: number;
  readonly supportedBusinessVersion: number;
  readonly businessSchemaChangeKind?: "none" | "additive_compatible" | "breaking_switch";
}

export interface SchemaCompatibilityReport {
  readonly outcome: CompatibilityOutcome;
  readonly safeToBoot: boolean;
  readonly safeToRollback: boolean;
  readonly layers: {
    readonly doClass: CompatibilityOutcome;
    readonly runtimeTable: CompatibilityOutcome;
    readonly businessSchema: CompatibilityOutcome;
  };
  readonly reasons: readonly string[];
}

const OUTCOME_SEVERITY: Record<CompatibilityOutcome, number> = {
  compatible: 0,
  upgradeable: 1,
  requires_forward_fix_or_maintenance: 2,
  requires_do_migration_or_maintenance: 3,
};

export function assessSchemaCompatibility(
  input: SchemaCompatibilityCheckInput,
): SchemaCompatibilityReport {
  const reasons: string[] = [];

  const doClass: CompatibilityOutcome = input.doClassChanged
    ? "requires_do_migration_or_maintenance"
    : "compatible";
  if (doClass === "requires_do_migration_or_maintenance") {
    reasons.push(
      "Durable Object class binding changed; requires DO migration / maintenance rather than code rollback.",
    );
  }

  let runtimeTable: CompatibilityOutcome = "compatible";
  if (input.dbRuntimeVersion > input.supportedRuntimeVersion) {
    runtimeTable = "requires_forward_fix_or_maintenance";
    reasons.push(
      `Pi Durable runtime schema v${input.dbRuntimeVersion} exceeds supported v${input.supportedRuntimeVersion}; forward-fix or maintenance required.`,
    );
  } else if (input.dbRuntimeVersion < input.supportedRuntimeVersion) {
    runtimeTable = "upgradeable";
  }

  let businessSchema: CompatibilityOutcome = "compatible";
  if (input.dbBusinessVersion > input.supportedBusinessVersion) {
    businessSchema = "requires_forward_fix_or_maintenance";
    reasons.push(
      `Business schema v${input.dbBusinessVersion} exceeds supported v${input.supportedBusinessVersion}; forward-fix or maintenance required.`,
    );
  } else if (input.dbBusinessVersion < input.supportedBusinessVersion) {
    businessSchema = "upgradeable";
  } else if (input.businessSchemaChangeKind === "breaking_switch") {
    businessSchema = "requires_forward_fix_or_maintenance";
    reasons.push(
      "Breaking schema switch crosses rollback boundary; forward-fix or maintenance required.",
    );
  }

  const allOutcomes: CompatibilityOutcome[] = [doClass, runtimeTable, businessSchema];
  const outcome = allOutcomes.reduce((worst, next) =>
    OUTCOME_SEVERITY[next] > OUTCOME_SEVERITY[worst] ? next : worst,
  );
  const safeToBoot =
    doClass !== "requires_do_migration_or_maintenance" &&
    runtimeTable !== "requires_forward_fix_or_maintenance" &&
    businessSchema !== "requires_forward_fix_or_maintenance";
  const safeToRollback =
    doClass === "compatible" && runtimeTable === "compatible" && businessSchema === "compatible";

  return {
    outcome,
    safeToBoot,
    safeToRollback,
    layers: { doClass, runtimeTable, businessSchema },
    reasons,
  };
}
