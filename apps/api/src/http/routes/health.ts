import {
  detailedHealthResponseSchema,
  processLivenessResponseSchema,
  publicHealthResponseSchema,
  type DetailedHealthResponse,
  type HealthState,
} from "@shiguang/shared";
import { Hono, type Context } from "hono";
import { getHub } from "../../durable/user-hub";
import { resolveAppVersion } from "../../lib/logger";
import type { AppEnv } from "../types";

export const healthRoutes = new Hono<AppEnv>();

const aggregateDependencies = (states: HealthState[]): HealthState => {
  if (states.includes("degraded")) return "degraded";
  if (states.includes("unknown")) return "unknown";
  return "ok";
};

export const probeR2 = async (bucket: R2Bucket | undefined) => {
  const start = Date.now();
  if (!bucket || typeof bucket.head !== "function") {
    return { status: "unknown" as const, latency_ms: 0, detail: "not_bound" };
  }
  try {
    await bucket.head("__health_probe__");
    return { status: "ok" as const, latency_ms: Math.max(0, Date.now() - start) };
  } catch {
    return {
      status: "degraded" as const,
      latency_ms: Math.max(0, Date.now() - start),
      error_category: "storage_r2",
    };
  }
};

const evaluateHealth = async (c: Context<AppEnv>): Promise<DetailedHealthResponse> => {
  const version = resolveAppVersion(c.env as unknown as Parameters<typeof resolveAppVersion>[0]);
  const correlationId = c.get("correlationId");
  const timestamp = new Date().toISOString();

  const [r2, hubDiag] = await Promise.all([
    probeR2(c.env.MEDIA),
    (async () => {
      const start = Date.now();
      try {
        return await getHub(c.env).healthDiagnostics();
      } catch {
        return {
          sqlite: {
            status: "degraded" as const,
            latency_ms: Math.max(0, Date.now() - start),
            error_category: "storage_sqlite",
          },
          model: { status: "unknown" as const, latency_ms: 0 },
          scheduler: { status: "unknown" as const, latency_ms: 0 },
          backup: { status: "unknown" as const, latency_ms: 0, wired: false, detail: "not_wired" },
          feishu: { status: "unknown" as const, latency_ms: 0, enabled: false },
          machine: {
            status: "unknown" as const,
            latency_ms: 0,
            online_count: 0,
            total_count: 0,
          },
          recent_events: [],
        };
      }
    })(),
  ]);

  const dependencies = aggregateDependencies([
    hubDiag.sqlite.status,
    r2.status,
    hubDiag.model.status,
    hubDiag.scheduler.status,
  ]);

  return detailedHealthResponseSchema.parse({
    status: dependencies,
    process: "ok",
    dependencies,
    version,
    timestamp,
    correlation_id: correlationId,
    checks: {
      sqlite: hubDiag.sqlite,
      r2,
      model: hubDiag.model,
      scheduler: hubDiag.scheduler,
      backup: hubDiag.backup,
      feishu: hubDiag.feishu,
      machine: hubDiag.machine,
    },
    recent_events: hubDiag.recent_events,
  });
};

const handleLiveness = (c: Context<AppEnv>) => {
  const version = resolveAppVersion(c.env as unknown as Parameters<typeof resolveAppVersion>[0]);
  return c.json(
    processLivenessResponseSchema.parse({
      status: "ok",
      process: "ok",
      version,
      timestamp: new Date().toISOString(),
    }),
    200,
  );
};

const handlePublicHealth = async (c: Context<AppEnv>) => {
  const full = await evaluateHealth(c);
  const payload = publicHealthResponseSchema.parse({
    status: full.status,
    process: full.process,
    dependencies: full.dependencies,
    version: full.version,
    timestamp: full.timestamp,
  });
  return c.json(payload, payload.dependencies === "degraded" ? 503 : 200);
};

healthRoutes.get("/health/live", handleLiveness);
healthRoutes.get("/api/health/live", handleLiveness);
healthRoutes.get("/health", handlePublicHealth);
healthRoutes.get("/api/health", handlePublicHealth);

healthRoutes.get("/api/health/details", async (c) => {
  const full = await evaluateHealth(c);
  return c.json(full, full.dependencies === "degraded" ? 503 : 200);
});
