import { UserHub } from "./durable/user-hub";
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
} satisfies ExportedHandler<Env>;
