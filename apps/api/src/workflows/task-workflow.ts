import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { getHub } from "../durable/user-hub";
import type { Env } from "../env";

export interface TaskWorkflowParams {
  sessionId: string;
}

/**
 * Durable shell around a background task run. The agent loop itself lives in
 * UserHub so it can read/write the single-user SQLite store; the Workflow gives
 * the run automatic retries and keeps it off the HTTP request path.
 */
export class TaskWorkflow extends WorkflowEntrypoint<Env, TaskWorkflowParams> {
  override async run(event: WorkflowEvent<TaskWorkflowParams>, step: WorkflowStep) {
    const result = await step.do(
      "run-agent-session",
      {
        retries: { limit: 1, delay: "10 seconds", backoff: "exponential" },
        timeout: "15 minutes",
      },
      async () => {
        await getHub(this.env).runSessionNow(event.payload.sessionId);
        return { sessionId: event.payload.sessionId };
      },
    );
    return result;
  }
}
