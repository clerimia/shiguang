import { DurableObject } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  createRegistry,
  defineEntry,
  defineExtension,
  defineSignal,
  defineTool,
  Harness,
  hook,
  ToolResultEntry,
  ToolTask,
  type Extension,
  type Harness as HarnessType,
  type JsonObject,
  type Report,
  type SettledSubmissionRecord,
  type SignalResult,
  type SubmissionId,
  type TaskId,
  type Wake,
} from "@earendil-works/pi-durable";
import {
  DurableObjectSqliteDatabase,
  openDurableObjectSqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Env } from "../env";
import { createPocModels, MOCK_MODEL_ID, MOCK_PROVIDER_ID } from "./pi-providers";

export const PocEmailApprovalSignal = defineSignal({
  name: "shiguang.poc.email_approval",
  version: 1,
  schema: obj({
    approved: bool(),
    editedArgs: opt(
      obj({
        to: opt(str()),
        subject: opt(str()),
        body: opt(str()),
      }),
    ),
  }),
});

const PocAuditEntry = defineEntry<{ ok: boolean; label: string }>("poc.audit");

export interface WakeEventRecord {
  active: boolean;
  at?: number;
  recordedAt: number;
}

export interface PocApprovalRow {
  id: string;
  tool_task_id: number;
  call_id: string;
  tool_name: string;
  original_args_json: string;
  edited_args_json: string | null;
  status: string;
  expires_at: number;
  created_at: number;
}

export interface PocNoteRow {
  id: string;
  body: string;
  created_at: number;
}

export interface PocSentEmailRow {
  id: string;
  approval_id: string;
  recipient: string;
  subject: string;
  body: string;
  created_at: number;
}

export interface PocReportRow {
  id: string;
  kind: string;
  summary: string;
  user_facing_message: string | null;
  created_at: number;
}

export interface PocSubmissionOutcome {
  submissionId: number;
  settled?: {
    status: string;
    type: string;
    reason?: string;
    detail?: string;
  };
  assistantText: string[];
  toolResults: Array<{ toolName: string; text: string; isError: boolean }>;
}

const extractTextBlocks = (
  content: readonly ({ type: string; text?: string } | { type: string })[],
): string =>
  content
    .filter(
      (block): block is { type: "text"; text: string } => block.type === "text" && "text" in block,
    )
    .map((block) => block.text)
    .join("\n");

/**
 * Isolated Durable Object PoC verifying `@earendil-works/pi-durable@1.10.0` on
 * Cloudflare Workers + DO SQLite + Miniflare without touching production `UserHub`.
 */
export class PiDurablePocHub extends DurableObject<Env> {
  private db!: DurableObjectSqliteDatabase;
  private harness!: HarnessType;
  private readonly ready: Promise<void>;
  private alarmQueue: Promise<void> = Promise.resolve();
  private alarmCount = 0;
  private clockOffsetMs = 0;
  private readonly wakeHistory: WakeEventRecord[] = [];
  private readonly harnessReports: Array<{ kind: string; error: string }> = [];

  private readonly now = (): number => Date.now() + this.clockOffsetMs;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      const fallback = Date.now() + 60_000;
      const currentAlarm = await this.ctx.storage.getAlarm();
      if (currentAlarm === null || currentAlarm > fallback) {
        await this.ctx.storage.setAlarm(fallback);
      }

      // Single DurableObjectSqliteDatabase instance; all custom tables & pi_ tables
      // share the same SerialQueue via WeakMap<storage, SerialQueue>.
      this.db = new DurableObjectSqliteDatabase(this.ctx.storage);
      await this.initCustomTables();

      const storage = await openDurableObjectSqliteStorage(this.ctx.storage, { prefix: "pi_" });
      const registry = createRegistry();
      registry.install(this.buildExtension());

      const models = createPocModels({
        ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
        LLM_API_KEY: env.LLM_API_KEY,
        LLM_BASE_URL: env.LLM_BASE_URL,
      });

      const onWake = (wake: Wake): void => {
        this.wakeHistory.push({
          active: wake.active,
          ...(wake.at !== undefined ? { at: wake.at } : {}),
          recordedAt: Date.now(),
        });
        void this.armAlarm(wake).catch(() => this.ctx.abort("Alarm write failed"));
      };

      const onReport = (report: Report): void => {
        this.harnessReports.push({
          kind: report.kind,
          error: report.error instanceof Error ? report.error.message : String(report.error),
        });
      };

      this.harness = await Harness.open(
        storage,
        {
          models,
          registry,
          now: this.now,
          onWake,
          onReport,
        },
        BACKGROUND_CONTEXT,
      );

      await this.armAlarm(this.harness.wake());
      this.harness.resume();
    });
  }

  private async initCustomTables(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS poc_notes (
        id TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS poc_approvals (
        id TEXT PRIMARY KEY,
        tool_task_id INTEGER NOT NULL,
        call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        original_args_json TEXT NOT NULL,
        edited_args_json TEXT,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS poc_sent_emails (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS poc_reports (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        user_facing_message TEXT,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private buildExtension(): Extension {
    const pocSaveNote = defineTool({
      name: "poc_save_note",
      description: "Save a note into custom SQLite table poc_notes via shared SerialQueue",
      parameters: obj({
        id: str(),
        body: str(),
      }),
      execute: async (args, api) => {
        await this.db.run(
          "INSERT OR REPLACE INTO poc_notes (id, body, created_at) VALUES (?, ?, ?)",
          args.id,
          args.body,
          api.now(),
        );
        return {
          output: [{ type: "text", text: `saved:${args.id}` }],
        };
      },
    });

    const reportResult = defineTool({
      name: "report_result",
      description: "Record structured terminal report and terminate generation round",
      parameters: obj({
        kind: str(),
        summary: str(),
        user_facing_message: opt(str()),
      }),
      execute: async (args, api) => {
        await this.db.run(
          "INSERT INTO poc_reports (id, kind, summary, user_facing_message, created_at) VALUES (?, ?, ?, ?, ?)",
          `rep_${crypto.randomUUID()}`,
          args.kind,
          args.summary,
          args.user_facing_message ?? null,
          api.now(),
        );
        return {
          output: [{ type: "text", text: `reported:${args.kind}` }],
          control: { terminate: true },
        };
      },
    });

    const pocDelayedEcho = defineTool({
      name: "poc_delayed_echo",
      description: "Sleep until deadline and echo after DO alarm triggers harness.resume()",
      parameters: obj({
        message: str(),
        delayMs: opt(num()),
      }),
      execute: async (args, api) => {
        if (api.wake === undefined) {
          const until = api.now() + (args.delayMs ?? 250);
          return {
            kind: "sleep",
            until,
            checkpoint: { stage: "woken", scheduledUntil: until },
          };
        }
        return {
          output: [{ type: "text", text: `woke:${args.message}:${api.wake.reason}` }],
        };
      },
    });

    const pocSendEmail = defineTool({
      name: "poc_send_email",
      description: "Send an email after passing ToolHooks.beforeTool approval Signal gate",
      parameters: obj({
        to: str(),
        subject: str(),
        body: str(),
      }),
      execute: async (args, api, context) => {
        const approvalId = (await api.memo<string>("approvalId", context)) ?? "unknown";
        await this.db.run(
          "INSERT INTO poc_sent_emails (id, approval_id, recipient, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          `eml_${crypto.randomUUID()}`,
          approvalId,
          args.to,
          args.subject,
          args.body,
          api.now(),
        );
        return {
          output: [{ type: "text", text: `sent to ${args.to}: ${args.subject}` }],
        };
      },
    });

    return defineExtension({
      name: "shiguang-poc",
      tools: [pocSaveNote, reportResult, pocDelayedEcho, pocSendEmail],
      hooks: [
        hook(ToolTask, {
          beforeTool: async (call, api, context) => {
            if (call.name !== "poc_send_email") return undefined;

            const approvalId = await api.memo("approvalId", `apv_${crypto.randomUUID()}`, context);
            const expiresAt = await api.memo("expiresAt", api.now() + 48 * 3600_000, context);
            const state = await api.readSignal(PocEmailApprovalSignal, approvalId, context);

            if (state === undefined) {
              await this.db.run(
                `INSERT OR IGNORE INTO poc_approvals
                  (id, tool_task_id, call_id, tool_name, original_args_json, status, expires_at, created_at)
                 VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
                approvalId,
                Number(api.taskId),
                call.id,
                call.name,
                JSON.stringify(call.arguments),
                expiresAt,
                api.now(),
              );
              return {
                sleep: {
                  signals: [PocEmailApprovalSignal.key(approvalId)],
                  until: expiresAt,
                },
              };
            }

            if (state.kind === "expired") {
              await this.db.run(
                "UPDATE poc_approvals SET status = 'expired' WHERE id = ?",
                approvalId,
              );
              return { block: "approval expired" };
            }

            if (!state.value.approved) {
              await this.db.run(
                "UPDATE poc_approvals SET status = 'rejected' WHERE id = ?",
                approvalId,
              );
              return { block: "user rejected" };
            }

            const edited = state.value.editedArgs;
            const merged: JsonObject = {
              ...call.arguments,
              ...(edited?.to !== undefined ? { to: edited.to } : {}),
              ...(edited?.subject !== undefined ? { subject: edited.subject } : {}),
              ...(edited?.body !== undefined ? { body: edited.body } : {}),
            };
            return { arguments: merged };
          },
        }),
      ],
    });
  }

  private armAlarm(wake: Wake): Promise<void> {
    this.alarmQueue = this.alarmQueue.then(async () => {
      const heartbeat = wake.active ? Date.now() + 60_000 : undefined;
      const at =
        heartbeat === undefined || wake.at === undefined
          ? (heartbeat ?? wake.at)
          : Math.min(heartbeat, wake.at);
      if (at === undefined) {
        await this.ctx.storage.deleteAlarm();
      } else {
        await this.ctx.storage.setAlarm(at);
      }
    });
    return this.alarmQueue;
  }

  private async flushAlarmQueue(): Promise<void> {
    await Promise.resolve();
    await this.alarmQueue;
  }

  override async alarm(): Promise<void> {
    await this.ready;
    this.alarmCount += 1;
    await this.armAlarm({ ...this.harness.wake(), active: true });
    this.harness.resume();
    await this.flushAlarmQueue();
  }

  async advanceClock(deltaMs: number): Promise<number> {
    await this.ready;
    this.clockOffsetMs += deltaMs;
    return this.now();
  }

  private async readConversationOutputs(): Promise<{
    assistantText: string[];
    toolResults: Array<{ toolName: string; text: string; isError: boolean }>;
  }> {
    const root = await this.harness.root(BACKGROUND_CONTEXT);
    const page = await root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
    const assistantText: string[] = [];
    const toolResults: Array<{ toolName: string; text: string; isError: boolean }> = [];

    for (const entry of page.items) {
      if (AssistantEntry.is(entry)) {
        const message = entry.model?.[0] as AssistantMessage | undefined;
        if (message) {
          const text = extractTextBlocks(message.content);
          if (text) assistantText.push(text);
        }
      } else if (ToolResultEntry.is(entry)) {
        const message = entry.model?.[0] as ToolResultMessage | undefined;
        if (message) {
          toolResults.push({
            toolName: message.toolName,
            text: extractTextBlocks(message.content),
            isError: message.isError,
          });
        }
      }
    }

    return { assistantText, toolResults };
  }

  private formatSettled(settled: SettledSubmissionRecord): PocSubmissionOutcome["settled"] {
    return {
      status: settled.status,
      type: settled.type,
      ...(settled.status === "unanswered"
        ? {
            reason: settled.reason,
            ...(settled.detail !== undefined ? { detail: JSON.stringify(settled.detail) } : {}),
          }
        : {}),
    };
  }

  async submitPrompt(
    input: string,
    options?: { requestId?: string; wait?: boolean },
  ): Promise<PocSubmissionOutcome> {
    await this.ready;
    await this.armAlarm({ ...this.harness.wake(), active: true });

    const root = await this.harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: MOCK_PROVIDER_ID, modelId: MOCK_MODEL_ID } },
    });
    const submission = await root.submit(
      {
        type: "input",
        content: input,
        ...(options?.requestId ? { requestId: options.requestId } : {}),
      },
      BACKGROUND_CONTEXT,
    );

    if (options?.wait === false) {
      await this.flushAlarmQueue();
      return {
        submissionId: Number(submission.id),
        assistantText: [],
        toolResults: [],
      };
    }

    const settled = await submission.wait(BACKGROUND_CONTEXT);
    await this.flushAlarmQueue();
    const outputs = await this.readConversationOutputs();
    return {
      submissionId: Number(submission.id),
      settled: this.formatSettled(settled),
      ...outputs,
    };
  }

  async waitForSubmission(submissionId: number): Promise<PocSubmissionOutcome> {
    await this.ready;
    const submission = await this.harness.submission(
      submissionId as SubmissionId,
      BACKGROUND_CONTEXT,
    );
    if (!submission) {
      throw new Error(`Submission ${submissionId} not found`);
    }
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    await this.flushAlarmQueue();
    const outputs = await this.readConversationOutputs();
    return {
      submissionId: Number(submission.id),
      settled: this.formatSettled(settled),
      ...outputs,
    };
  }

  async getInspectionState(submissionId?: number): Promise<{
    submissionStatus: string | null;
    wake: { active: boolean; at?: number };
    alarmAt: number | null;
    alarmCount: number;
    wakeHistory: WakeEventRecord[];
    sleepingTools: Array<{
      taskId: number;
      inspectorKind: string;
      until?: number;
      checkpointPhase?: string;
    }>;
    pendingApprovals: PocApprovalRow[];
    harnessReports: Array<{ kind: string; error: string }>;
  }> {
    await this.ready;
    await this.flushAlarmQueue();
    const inspected = await this.harness.inspect(BACKGROUND_CONTEXT);
    const subStatus =
      submissionId !== undefined
        ? ((
            await (
              await this.harness.submission(submissionId as SubmissionId, BACKGROUND_CONTEXT)
            )?.status(BACKGROUND_CONTEXT)
          )?.status ?? null)
        : null;

    const sleepingTools = inspected.tasks
      .filter((item) => item.record.kind === "pi.tool" && item.record.state.status === "sleeping")
      .map((item) => {
        const checkpoint = item.record.state.checkpoint as { phase?: string } | undefined;
        const sleepUntil =
          item.record.state.status === "sleeping" ? item.record.state.until : undefined;
        return {
          taskId: Number(item.record.id),
          inspectorKind: item.state.kind,
          ...(sleepUntil !== undefined ? { until: sleepUntil } : {}),
          ...(checkpoint?.phase ? { checkpointPhase: checkpoint.phase } : {}),
        };
      });

    const pendingApprovals = await this.db.all<PocApprovalRow>(
      "SELECT * FROM poc_approvals WHERE status = 'pending' ORDER BY created_at ASC",
    );
    const wake = this.harness.wake();

    return {
      submissionStatus: subStatus,
      wake: {
        active: wake.active,
        ...(wake.at !== undefined ? { at: wake.at } : {}),
      },
      alarmAt: await this.ctx.storage.getAlarm(),
      alarmCount: this.alarmCount,
      wakeHistory: [...this.wakeHistory],
      sleepingTools,
      pendingApprovals,
      harnessReports: [...this.harnessReports],
    };
  }

  async resolveApproval(
    approvalId: string,
    decision: {
      approved: boolean;
      editedArgs?: { to?: string; subject?: string; body?: string };
    },
  ): Promise<{ signalResult: SignalResult; approvalId: string; toolTaskId: number }> {
    await this.ready;
    const row = await this.db.get<PocApprovalRow>(
      "SELECT * FROM poc_approvals WHERE id = ?",
      approvalId,
    );
    if (!row) {
      throw new Error(`Approval ${approvalId} not found`);
    }

    const cleanEdited = decision.editedArgs
      ? {
          ...(decision.editedArgs.to !== undefined ? { to: decision.editedArgs.to } : {}),
          ...(decision.editedArgs.subject !== undefined
            ? { subject: decision.editedArgs.subject }
            : {}),
          ...(decision.editedArgs.body !== undefined ? { body: decision.editedArgs.body } : {}),
        }
      : undefined;

    const signalPayload = {
      approved: decision.approved,
      ...(cleanEdited && Object.keys(cleanEdited).length > 0 ? { editedArgs: cleanEdited } : {}),
    };

    await this.armAlarm({ ...this.harness.wake(), active: true });
    const signalResult = await this.harness.signal(
      row.tool_task_id as TaskId,
      PocEmailApprovalSignal,
      approvalId,
      signalPayload,
      BACKGROUND_CONTEXT,
    );

    if (signalResult === "delivered") {
      await this.db.run(
        "UPDATE poc_approvals SET status = ?, edited_args_json = ? WHERE id = ?",
        decision.approved ? "approved" : "rejected",
        cleanEdited ? JSON.stringify(cleanEdited) : null,
        approvalId,
      );
    }

    await this.flushAlarmQueue();
    return {
      signalResult,
      approvalId,
      toolTaskId: row.tool_task_id,
    };
  }

  async runSharedQueueConflictCheck(): Promise<{
    piTables: string[];
    pocTables: string[];
    noteIds: string[];
    rollbackCaught: boolean;
    piCommitSucceeded: boolean;
    auditEntriesCount: number;
  }> {
    await this.ready;
    const root = await this.harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: MOCK_PROVIDER_ID, modelId: MOCK_MODEL_ID } },
    });

    const now = Date.now();
    let rollbackCaught = false;
    let piCommitSucceeded = false;

    await Promise.all([
      this.db.transaction(async (tx) => {
        await tx.run(
          "INSERT OR REPLACE INTO poc_notes (id, body, created_at) VALUES (?, ?, ?)",
          "tx_ok",
          "committed via shared SerialQueue",
          now,
        );
      }),
      this.db
        .transaction(async (tx) => {
          await tx.run(
            "INSERT OR REPLACE INTO poc_notes (id, body, created_at) VALUES (?, ?, ?)",
            "tx_rollback",
            "must roll back",
            now,
          );
          throw new Error("intentional rollback");
        })
        .catch(() => {
          rollbackCaught = true;
        }),
      this.db.run(
        "INSERT OR REPLACE INTO poc_notes (id, body, created_at) VALUES (?, ?, ?)",
        "direct_ok",
        "queued alongside pi commit",
        now,
      ),
      root
        .commit(async (tx) => {
          await tx.appendEntry(PocAuditEntry, root.id, {
            data: { ok: true, label: "shared-queue-check" },
          });
        }, BACKGROUND_CONTEXT)
        .then(() => {
          piCommitSucceeded = true;
        }),
    ]);

    const tables = await this.db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    const notes = await this.db.all<PocNoteRow>("SELECT * FROM poc_notes ORDER BY id");
    const entries = await root.entries({ order: "ascending" }, 50, undefined, BACKGROUND_CONTEXT);
    const auditEntriesCount = entries.items.filter((entry) => PocAuditEntry.is(entry)).length;

    return {
      piTables: tables.map((t) => t.name).filter((name) => name.startsWith("pi_")),
      pocTables: tables.map((t) => t.name).filter((name) => name.startsWith("poc_")),
      noteIds: notes.map((n) => n.id),
      rollbackCaught,
      piCommitSucceeded,
      auditEntriesCount,
    };
  }

  async getPocSnapshot(): Promise<{
    notes: PocNoteRow[];
    approvals: PocApprovalRow[];
    sentEmails: PocSentEmailRow[];
    reports: PocReportRow[];
    wakeHistory: WakeEventRecord[];
    alarmCount: number;
    alarmAt: number | null;
    harnessReports: Array<{ kind: string; error: string }>;
  }> {
    await this.ready;
    await this.flushAlarmQueue();
    const [notes, approvals, sentEmails, reports, alarmAt] = await Promise.all([
      this.db.all<PocNoteRow>("SELECT * FROM poc_notes ORDER BY created_at ASC"),
      this.db.all<PocApprovalRow>("SELECT * FROM poc_approvals ORDER BY created_at ASC"),
      this.db.all<PocSentEmailRow>("SELECT * FROM poc_sent_emails ORDER BY created_at ASC"),
      this.db.all<PocReportRow>("SELECT * FROM poc_reports ORDER BY created_at ASC"),
      this.ctx.storage.getAlarm(),
    ]);
    return {
      notes,
      approvals,
      sentEmails,
      reports,
      wakeHistory: [...this.wakeHistory],
      alarmCount: this.alarmCount,
      alarmAt,
      harnessReports: [...this.harnessReports],
    };
  }
}
