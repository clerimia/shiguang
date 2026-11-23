import { UserHub } from "./durable/user-hub";
import type { Env } from "./env";
import { app } from "./http/app";
import { DreamingWorkflow } from "./workflows/dreaming-workflow";
import { TaskWorkflow } from "./workflows/task-workflow";

export { UserHub, TaskWorkflow, DreamingWorkflow };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/") || url.pathname === "/ws") {
      return app.fetch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
