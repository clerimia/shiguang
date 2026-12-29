import { getHub, UserHub } from "./durable/user-hub";
import { isEnvMaintenanceMode, isEnvRecoveryMode } from "./durable/recovery-mode";
import type { Env } from "./env";
import { app } from "./http/app";

export { UserHub };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.pathname === "/health" ||
      url.pathname === "/health/live" ||
      url.pathname.startsWith("/api/") ||
      url.pathname === "/ws" ||
      url.pathname === "/share" ||
      url.pathname.startsWith("/share/")
    ) {
      return app.fetch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (!env.BACKUP_BUCKET || isEnvRecoveryMode(env) || isEnvMaintenanceMode(env)) return;
    ctx.waitUntil(
      getHub(env)
        .runBackup({ kind: "daily" })
        .catch(() => {
          // Failure is persisted in backup_registry_state with a redacted error_code.
        }),
    );
  },
} satisfies ExportedHandler<Env>;
