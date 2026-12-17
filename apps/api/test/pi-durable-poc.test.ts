import { env, evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import {
  ANTHROPIC_LIGHT_PROVIDER_ID,
  createPocModels,
  MOCK_MODEL_ID,
  MOCK_PROVIDER_ID,
  OPENAI_LIGHT_PROVIDER_ID,
} from "../src/poc/pi-providers";

const getPocStub = (name: string) => {
  const typedEnv = env as unknown as Env;
  if (!typedEnv.PI_POC_HUB) {
    throw new Error("PI_POC_HUB binding is missing in Miniflare test environment");
  }
  return typedEnv.PI_POC_HUB.get(typedEnv.PI_POC_HUB.idFromName(name));
};

const waitForCondition = async <T>(
  probe: () => Promise<T | null>,
  attempts = 80,
  intervalMs = 40,
): Promise<T> => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await probe();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("PoC condition did not hold in time");
};

describe("pi-durable 1.10.0 Cloudflare DO / Miniflare gate PoC", () => {
  it("(a) shares DurableObjectSqliteDatabase SerialQueue between pi_ tables and custom tables", async () => {
    const stub = getPocStub("poc-shared-queue");
    const result = await stub.runSharedQueueConflictCheck();

    expect(result.piTables).toEqual(
      expect.arrayContaining([
        "pi_conversations",
        "pi_entries",
        "pi_documents",
        "pi_tasks",
        "pi_submissions",
      ]),
    );
    expect(result.pocTables).toEqual(
      expect.arrayContaining(["poc_notes", "poc_approvals", "poc_sent_emails", "poc_reports"]),
    );
    expect(result.rollbackCaught).toBe(true);
    expect(result.piCommitSucceeded).toBe(true);
    expect(result.auditEntriesCount).toBe(1);
    expect(result.noteIds).toEqual(["direct_ok", "tx_ok"]);
  });

  it("(b) drives Conversation via deterministic [mock]{...} provider through tool calls and report_result", async () => {
    const stub = getPocStub("poc-deterministic-mock");
    const directive = JSON.stringify({
      tools: [
        {
          tool: "poc_save_note",
          args: { id: "note_b1", body: "offline mock ok" },
        },
      ],
      report: {
        kind: "success",
        summary: "saved b1",
        user_facing_message: "已完成离线调用",
      },
    });

    const outcome = await stub.submitPrompt(`[mock]${directive}`);
    expect(outcome.settled?.status).toBe("done");
    expect(outcome.toolResults).toEqual([
      { toolName: "poc_save_note", text: "saved:note_b1", isError: false },
      { toolName: "report_result", text: "reported:success", isError: false },
    ]);

    const snapshot = await stub.getPocSnapshot();
    expect(snapshot.notes).toHaveLength(1);
    expect(snapshot.notes[0]).toMatchObject({ id: "note_b1", body: "offline mock ok" });
    expect(snapshot.reports).toHaveLength(1);
    expect(snapshot.reports[0]).toMatchObject({
      kind: "success",
      summary: "saved b1",
      user_facing_message: "已完成离线调用",
    });
    expect(snapshot.harnessReports).toEqual([]);
  });

  it("(c) disables background timers via onWake and resumes sleeping tasks through DO alarm()", async () => {
    const stub = getPocStub("poc-alarm-resume");
    const directive = JSON.stringify({
      tools: [
        {
          tool: "poc_delayed_echo",
          args: { message: "alarm-ping", delayMs: 5_000 },
        },
      ],
      finalText: "alarm-done",
    });

    const submitted = await stub.submitPrompt(`[mock]${directive}`, { wait: false });

    const sleepingState = await waitForCondition(async () => {
      const state = await stub.getInspectionState(submitted.submissionId);
      return state.sleepingTools.length === 1 &&
        state.wake.active === false &&
        state.wake.at !== undefined &&
        state.alarmAt !== null
        ? state
        : null;
    });

    expect(sleepingState.alarmCount).toBe(0);
    expect(sleepingState.sleepingTools[0]?.inspectorKind).toBe("sleeping");
    expect(sleepingState.wakeHistory.some((w) => w.active === false && w.at !== undefined)).toBe(
      true,
    );

    // Advance Harness clock past `until` without triggering DO alarm yet:
    // proves `onWake` suppressed internal setTimeout timers in Workers.
    await stub.advanceClock(6_000);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const stillSleeping = await stub.getInspectionState(submitted.submissionId);
    expect(stillSleeping.submissionStatus).not.toBe("done");
    expect(stillSleeping.sleepingTools).toHaveLength(1);
    expect(stillSleeping.sleepingTools[0]?.inspectorKind).toBe("pending");
    expect(stillSleeping.alarmCount).toBe(0);

    const alarmRan = await runDurableObjectAlarm(stub);
    expect(alarmRan).toBe(true);

    const outcome = await stub.waitForSubmission(submitted.submissionId);
    expect(outcome.settled?.status).toBe("done");
    expect(outcome.toolResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolName: "poc_delayed_echo",
          text: "woke:alarm-ping:time",
          isError: false,
        }),
      ]),
    );
    expect(outcome.assistantText).toContain("alarm-done");

    const snapshot = await stub.getPocSnapshot();
    expect(snapshot.alarmCount).toBeGreaterThanOrEqual(1);
    expect(snapshot.alarmAt).toBeNull();
    expect(snapshot.harnessReports).toEqual([]);
  });

  it("(c-realtime) Miniflare DO alarm fires automatically at wake.at and triggers harness.resume()", async () => {
    const stub = getPocStub("poc-alarm-realtime");
    const directive = JSON.stringify({
      tools: [
        {
          tool: "poc_delayed_echo",
          args: { message: "realtime-ping", delayMs: 120 },
        },
      ],
      finalText: "realtime-alarm-done",
    });

    const outcome = await stub.submitPrompt(`[mock]${directive}`);
    expect(outcome.settled?.status).toBe("done");
    expect(outcome.toolResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolName: "poc_delayed_echo",
          text: "woke:realtime-ping:time",
          isError: false,
        }),
      ]),
    );
    expect(outcome.assistantText).toContain("realtime-alarm-done");

    const snapshot = await stub.getPocSnapshot();
    expect(snapshot.alarmCount).toBeGreaterThanOrEqual(1);
    expect(snapshot.alarmAt).toBeNull();
    expect(snapshot.harnessReports).toEqual([]);
  });

  it("(d) parks approval tool via ToolHooks.beforeTool + api.memo + Signal, survives DO eviction, and resumes with editedArgs", async () => {
    const stub = getPocStub("poc-approval-signal-edit");
    const directive = JSON.stringify({
      tools: [
        {
          tool: "poc_send_email",
          args: {
            to: "draft@example.com",
            subject: "Draft Subject",
            body: "Draft Body",
          },
        },
      ],
      finalText: "email-approved-done",
    });

    const submitted = await stub.submitPrompt(`[mock]${directive}`, { wait: false });

    const parkedState = await waitForCondition(async () => {
      const state = await stub.getInspectionState(submitted.submissionId);
      return state.pendingApprovals.length === 1 &&
        state.sleepingTools.length === 1 &&
        state.wake.active === false
        ? state
        : null;
    });

    const approval = parkedState.pendingApprovals[0]!;
    expect(approval.status).toBe("pending");
    expect(JSON.parse(approval.original_args_json)).toEqual({
      to: "draft@example.com",
      subject: "Draft Subject",
      body: "Draft Body",
    });
    expect((await stub.getPocSnapshot()).sentEmails).toHaveLength(0);

    // Simulate real Cloudflare DO eviction while sleeping, then reopen and verify idempotency.
    await evictDurableObject(stub);
    const afterEvict = await stub.getPocSnapshot();
    expect(afterEvict.approvals).toHaveLength(1);
    expect(afterEvict.approvals[0]?.id).toBe(approval.id);
    expect(afterEvict.sentEmails).toHaveLength(0);

    const resolved = await stub.resolveApproval(approval.id, {
      approved: true,
      editedArgs: {
        to: "edited@example.com",
        subject: "Edited Subject",
        body: "Edited Body",
      },
    });
    expect(resolved.signalResult).toBe("delivered");

    const outcome = await stub.waitForSubmission(submitted.submissionId);
    expect(outcome.settled?.status).toBe("done");
    expect(outcome.assistantText).toContain("email-approved-done");

    const finalSnapshot = await stub.getPocSnapshot();
    expect(finalSnapshot.sentEmails).toHaveLength(1);
    expect(finalSnapshot.sentEmails[0]).toMatchObject({
      approval_id: approval.id,
      recipient: "edited@example.com",
      subject: "Edited Subject",
      body: "Edited Body",
    });
    expect(finalSnapshot.approvals[0]?.status).toBe("approved");
    expect(finalSnapshot.harnessReports).toEqual([]);

    // Replaying the same signal after completion must report closed and never re-send.
    const replay = await stub.resolveApproval(approval.id, { approved: true });
    expect(replay.signalResult).toBe("closed");
    expect((await stub.getPocSnapshot()).sentEmails).toHaveLength(1);
  });

  it("(d-reject) blocks suspended approval tool when Signal rejects", async () => {
    const stub = getPocStub("poc-approval-signal-reject");
    const directive = JSON.stringify({
      tools: [
        {
          tool: "poc_send_email",
          args: {
            to: "draft@example.com",
            subject: "Will Reject",
            body: "Body",
          },
        },
      ],
      finalText: "email-rejected-done",
    });

    const submitted = await stub.submitPrompt(`[mock]${directive}`, { wait: false });
    const parkedState = await waitForCondition(async () => {
      const state = await stub.getInspectionState(submitted.submissionId);
      return state.pendingApprovals.length === 1 && state.sleepingTools.length === 1 ? state : null;
    });

    const approval = parkedState.pendingApprovals[0]!;
    const resolved = await stub.resolveApproval(approval.id, { approved: false });
    expect(resolved.signalResult).toBe("delivered");

    const outcome = await stub.waitForSubmission(submitted.submissionId);
    expect(outcome.settled?.status).toBe("done");
    expect(outcome.assistantText).toContain("email-rejected-done");
    expect(outcome.toolResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolName: "poc_send_email",
          isError: true,
        }),
      ]),
    );
    const toolText = outcome.toolResults.find((t) => t.toolName === "poc_send_email")?.text ?? "";
    expect(toolText).toContain("user rejected");

    const finalSnapshot = await stub.getPocSnapshot();
    expect(finalSnapshot.sentEmails).toHaveLength(0);
    expect(finalSnapshot.approvals[0]?.status).toBe("rejected");
  });

  it("supports pure-fetch Anthropic and OpenAI-compatible adapters via createModels + createProvider", async () => {
    const models = createPocModels({
      ANTHROPIC_API_KEY: "test-anth-key",
      LLM_API_KEY: "test-oai-key",
    });

    const mockModel = models.getModel(MOCK_PROVIDER_ID, MOCK_MODEL_ID);
    const anthModel = models.getModel(ANTHROPIC_LIGHT_PROVIDER_ID, "claude-sonnet-5-5");
    const oaiModel = models.getModel(OPENAI_LIGHT_PROVIDER_ID, "gpt-4.1-mini");
    expect(mockModel).toBeDefined();
    expect(anthModel).toBeDefined();
    expect(oaiModel).toBeDefined();

    const anthResult = await models.completeSimple(
      anthModel!,
      {
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      },
      {
        fetch: async (input, init) => {
          expect(String(input)).toBe("https://api.anthropic.com/v1/messages");
          expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("test-anth-key");
          return new Response(
            JSON.stringify({
              id: "msg_1",
              model: "claude-sonnet-5-5",
              content: [{ type: "text", text: "hello from anthropic fetch" }],
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    expect(anthResult.stopReason).toBe("stop");
    expect(anthResult.content).toEqual([{ type: "text", text: "hello from anthropic fetch" }]);

    const oaiResult = await models.completeSimple(
      oaiModel!,
      {
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      },
      {
        fetch: async (input, init) => {
          expect(String(input)).toBe("https://api.openai.com/v1/chat/completions");
          expect((init?.headers as Record<string, string>).authorization).toBe(
            "Bearer test-oai-key",
          );
          return new Response(
            JSON.stringify({
              id: "chatcmpl_1",
              model: "gpt-4.1-mini",
              choices: [{ message: { content: "hello from openai fetch" } }],
              usage: { prompt_tokens: 8, completion_tokens: 4 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    expect(oaiResult.stopReason).toBe("stop");
    expect(oaiResult.content).toEqual([{ type: "text", text: "hello from openai fetch" }]);
  });
});
