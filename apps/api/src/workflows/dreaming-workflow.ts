import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { reflectDreaming, type DreamingInput, type DreamingResult } from "../agent/dreaming";
import { createLlm } from "../agent/llm";
import { getHub } from "../durable/user-hub";
import type { Env } from "../env";

export interface DreamingWorkflowParams {
  sessionId: string;
}

interface GatheredPayload {
  sessionId: string;
  gatheredAt: number;
  input: DreamingInput;
}

/**
 * Gather → Reflect → Commit, the pipeline from the HLD. Memory files are loaded
 * during Gather, so the separate Load step collapses into it.
 */
export class DreamingWorkflow extends WorkflowEntrypoint<Env, DreamingWorkflowParams> {
  override async run(event: WorkflowEvent<DreamingWorkflowParams>, step: WorkflowStep) {
    const sessionId = event.payload.sessionId;
    const hub = () => getHub(this.env);

    const gathered = await step.do(
      "gather",
      { retries: { limit: 2, delay: "5 seconds" }, timeout: "2 minutes" },
      async (): Promise<GatheredPayload> => {
        const result = await hub().dreamingGather(sessionId);
        return {
          sessionId: result.sessionId,
          gatheredAt: result.gatheredAt,
          input: result.input,
        };
      },
    );

    const reflection = await step.do(
      "reflect",
      { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
      async (): Promise<DreamingResult> => reflectDreaming(createLlm(this.env), gathered.input),
    );

    const changed = await step.do(
      "commit",
      { retries: { limit: 2, delay: "5 seconds" }, timeout: "2 minutes" },
      async (): Promise<number> => {
        const result = await hub().dreamingCommit(sessionId, reflection);
        return result.changed;
      },
    );

    return { sessionId, changedFiles: changed };
  }
}
