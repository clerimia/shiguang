import { DurableObjectSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { searchMemoryFiles } from "../src/durable/repos/memory";
import { listMoments } from "../src/durable/repos/moment-reads";
import { initializeSchema } from "../src/durable/schema";
import type { SqliteExecutor } from "../src/durable/sqlite";
import { getHub } from "../src/durable/user-hub";
import type { Env } from "../src/env";

const bindings = env as unknown as Env;

const SENTINEL = "FTS_LEAK_SENTINEL_97";

const exceptionShapes = (): Array<{ label: string; error: unknown }> => [
  { label: "Error.message", error: new Error(`FTS boom: ${SENTINEL}`) },
  { label: "string", error: `raw thrown string: ${SENTINEL}` },
  { label: "object.reason", error: { reason: `secret reason: ${SENTINEL}` } },
  {
    label: "Error.code",
    error: Object.assign(new Error("boom"), { code: `ERR_${SENTINEL}` }),
  },
];

const wrapMatchExecutor = (
  base: SqliteExecutor,
  onMatch: () => Promise<never> | Promise<[]>,
): SqliteExecutor => ({
  exec: (sql) => base.exec(sql),
  run: (sql, ...params) => base.run(sql, ...params),
  runCounted: (sql, ...params) => base.runCounted(sql, ...params),
  get: (sql, ...params) => base.get(sql, ...params),
  all: async <T extends object>(sql: string, ...params: Parameters<SqliteExecutor["all"]>[1][]) => {
    if (sql.includes("MATCH ?")) {
      return (await onMatch()) as unknown as T[];
    }
    return base.all<T>(sql, ...(params as []));
  },
});

const parseFirstWarn = (calls: unknown[][]): Record<string, unknown> => {
  expect(calls).toHaveLength(1);
  const raw = String(calls[0]?.[0] ?? "");
  return JSON.parse(raw) as Record<string, unknown>;
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("#97 FTS query fallback log redaction", () => {
  it("redacts all exception shapes in searchMemoryFiles, falls back to LIKE identically, and stays silent on empty FTS", async () => {
    await runInDurableObject(getHub(bindings), async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await initializeSchema(db);
      const now = 1_700_000_000_000;
      await db.run(
        `INSERT INTO memory_files (path, folder, title, content_md, version, updated_at)
         VALUES (?, ?, ?, ?, 1, ?)`,
        "notes/fts-probe.md",
        "notes",
        "Alpha Memory",
        "Record about nebulaprobe keyword",
        now,
      );

      const baseline = await searchMemoryFiles(db, {
        q: "nebulaprobe",
        ftsVirtual: false,
      });
      expect(baseline).toHaveLength(1);
      expect(baseline[0]?.path).toBe("notes/fts-probe.md");

      for (const shape of exceptionShapes()) {
        const warnCalls: unknown[][] = [];
        const spy = vi.spyOn(console, "warn").mockImplementation((...args) => {
          warnCalls.push(args);
        });
        try {
          const failingDb = wrapMatchExecutor(db, async () => {
            throw shape.error;
          });
          const hits = await searchMemoryFiles(failingDb, {
            q: "nebulaprobe",
            ftsVirtual: true,
          });
          expect(hits, shape.label).toEqual(baseline);
        } finally {
          spy.mockRestore();
        }

        const entry = parseFirstWarn(warnCalls);
        expect(JSON.stringify(entry), shape.label).not.toContain(SENTINEL);
        expect(entry.event, shape.label).toBe("memory.fts_fallback");
        expect(entry.errorCategory, shape.label).toBe("storage_sqlite");
        expect(entry.detail, shape.label).toBe("memory FTS search failed, falling back to LIKE");
        expect(entry.error, shape.label).toBeUndefined();
      }

      // 正常空结果回退 LIKE 保持静默，不发告警。
      const silentSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const emptyFtsDb = wrapMatchExecutor(db, async () => []);
        const hits = await searchMemoryFiles(emptyFtsDb, {
          q: "nebulaprobe",
          ftsVirtual: true,
        });
        expect(hits).toEqual(baseline);
        expect(silentSpy).not.toHaveBeenCalled();
      } finally {
        silentSpy.mockRestore();
      }
    });
  });

  it("redacts all exception shapes in listMoments, falls back to LIKE identically, and stays silent on empty FTS", async () => {
    await runInDurableObject(getHub(bindings), async (_instance, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await initializeSchema(db);
      const now = 1_700_000_000_000;
      await db.run(
        `INSERT INTO moments (id, content, happened_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        "mom_fts_probe",
        "Captured zenithprobe insight today",
        now,
        now,
        now,
      );

      const baseline = await listMoments(db, {
        q: "zenithprobe",
        ftsVirtual: false,
      });
      expect(baseline.items).toHaveLength(1);
      expect(baseline.items[0]?.id).toBe("mom_fts_probe");

      for (const shape of exceptionShapes()) {
        const warnCalls: unknown[][] = [];
        const spy = vi.spyOn(console, "warn").mockImplementation((...args) => {
          warnCalls.push(args);
        });
        try {
          const failingDb = wrapMatchExecutor(db, async () => {
            throw shape.error;
          });
          const result = await listMoments(failingDb, {
            q: "zenithprobe",
            ftsVirtual: true,
          });
          expect(result, shape.label).toEqual(baseline);
        } finally {
          spy.mockRestore();
        }

        const entry = parseFirstWarn(warnCalls);
        expect(JSON.stringify(entry), shape.label).not.toContain(SENTINEL);
        expect(entry.event, shape.label).toBe("moments.fts_fallback");
        expect(entry.errorCategory, shape.label).toBe("storage_sqlite");
        expect(entry.detail, shape.label).toBe("stream FTS query failed, falling back to LIKE");
        expect(entry.error, shape.label).toBeUndefined();
      }

      // 正常空结果回退 LIKE 保持静默，不发告警。
      const silentSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const emptyFtsDb = wrapMatchExecutor(db, async () => []);
        const result = await listMoments(emptyFtsDb, {
          q: "zenithprobe",
          ftsVirtual: true,
        });
        expect(result).toEqual(baseline);
        expect(silentSpy).not.toHaveBeenCalled();
      } finally {
        silentSpy.mockRestore();
      }
    });
  });
});
