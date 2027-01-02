import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  defineDoc,
  defineEntry,
  defineSignal,
  LiveDoc,
  type HookApi,
  type JsonObject,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type {
  ArtifactRef,
  Channel,
  CostTier,
  MachineNode,
  MessageLineage,
  ModelTier,
  ProductionKind,
  SessionKind,
  TaskCallback,
  TaskEffort,
  TaskSource,
  ToolSet,
  TriggerType,
} from "@shiguang/shared";
import { artifactRefsSchema, newId } from "@shiguang/shared";
import type { DreamingProgress } from "../../domains/daily";
import { nextRunAt } from "../../lib/cron";
import { truncate } from "../../lib/text";

/* ------------------------------------------------------------------ */
/* Entries, Docs & Generic ApprovalSignal                              */
/* ------------------------------------------------------------------ */

export interface ShiguangUserInputData {
  message_id: string;
  channel: Channel;
  display: string;
  turn_id: string;
  trigger_type: TriggerType;
  trigger_source: string;
  origin_message_id: string | null;
  source_moment_ids: string[];
  source_artifact_refs: ArtifactRef[];
  created_at: number;
  [key: string]: JsonValue;
}

export const UserInputEntry = defineEntry<ShiguangUserInputData>("shiguang.user_input");

export interface ShiguangTaskCallbackData extends TaskCallback {
  [key: string]: JsonValue;
}

export const TaskCallbackEntry = defineEntry<ShiguangTaskCallbackData>("shiguang.task_callback");
export const AnchorEntry = defineEntry<{ created_at: number }>("shiguang.anchor");

export interface ShiguangSessionMeta extends JsonObject {
  homeId: string | null;
  machineRole: MachineNode["role"] | null;
  sessionId: string;
  taskId: string;
  runId: string;
  kind: SessionKind;
  source: TaskSource;
  title: string;
  channel: string;
  sourceChannel: Channel;
  targetChannel: Channel;
  effort: TaskEffort;
  isScheduled: boolean;
  inTimeline: boolean;
  notifyToTimeline: boolean;
  turnId: string | null;
  triggerType: TriggerType;
  triggerSource: string;
  originMessageId: string | null;
  sourceMomentIds: string[];
  sourceArtifactRefs: ArtifactRef[];
  observedArtifactHeads: Record<string, number>;
  dreamingProgress: DreamingProgress | null;
  routineTaskId: string | null;
  importPath: string | null;
  importImageKey: string | null;
  profileModelTier: ModelTier;
  profileCostTier: CostTier;
  toolSet: ToolSet;
  timezone: string;
}

export const ShiguangSessionMetaDoc = defineDoc<ShiguangSessionMeta>({
  kind: "shiguang.session_meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    homeId: null,
    machineRole: null,
    sessionId: "main",
    taskId: "main",
    runId: "main",
    kind: "channel_root",
    source: "user_request",
    title: "主对话",
    channel: "chat:web",
    sourceChannel: "web",
    targetChannel: "web",
    effort: "medium",
    isScheduled: false,
    inTimeline: true,
    notifyToTimeline: true,
    turnId: null,
    triggerType: "user_message",
    triggerSource: "chat",
    originMessageId: null,
    sourceMomentIds: [],
    sourceArtifactRefs: [],
    observedArtifactHeads: {},
    dreamingProgress: null,
    routineTaskId: null,
    importPath: null,
    importImageKey: null,
    profileModelTier: "fast",
    profileCostTier: "standard",
    toolSet: "channel_root",
    timezone: "Asia/Shanghai",
  }),
  checkpointWhen: () => true,
});

export interface BufferedConclusion extends JsonObject {
  kind: ProductionKind;
  summary: string;
  user_facing_message: string | null;
}

export interface ShiguangRunBuffer extends JsonObject {
  runKey: string;
  startedAt: number;
  parts: JsonValue[];
  conclusion: BufferedConclusion | null;
  memoryVersions: Record<string, number>;
  modifiedMemoryPaths: string[];
  publishedArtifactRefs: ArtifactRef[];
}

export const ShiguangRunBufferDoc = defineDoc<ShiguangRunBuffer>({
  kind: "shiguang.run_buffer",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    runKey: "",
    startedAt: 0,
    parts: [],
    conclusion: null,
    memoryVersions: {},
    modifiedMemoryPaths: [],
    publishedArtifactRefs: [],
  }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 8,
});

/**
 * Generic HITL approval signal serving high-risk Machine operations
 * and restricted MCP tool calls.
 */
export const ApprovalSignal = defineSignal({
  name: "shiguang.approval",
  version: 2,
  schema: obj({
    approved: bool(),
    edited_params_json: opt(str()),
    note: opt(str()),
  }),
});

/* ------------------------------------------------------------------ */
/* Shared Constants, Schemas & Helpers                                 */
/* ------------------------------------------------------------------ */

export const VALID_EFFORTS: readonly TaskEffort[] = ["low", "medium", "high"];
export const VALID_CHANNELS: readonly Channel[] = ["web", "feishu"];
export const CHANNEL_ROOT_MAX_ARTIFACT_TEXT = 3000;

export const artifactVersion = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const priorArtifactRefs = opt(arr(obj({ artifact_id: str(), version: artifactVersion })));
export const inputRefsSchema = artifactRefsSchema.max(20).optional();

export const previewRuns = (crons: string[], timezone: string): string[] => {
  const from = new Date();
  const runs: string[] = [];
  for (const expression of crons) {
    let cursor = from;
    for (let i = 0; i < 3; i += 1) {
      const next = nextRunAt(expression, cursor, timezone);
      if (!next) break;
      runs.push(new Date(next).toISOString());
      cursor = new Date(next + 1000);
    }
  }
  return runs.sort().slice(0, 3);
};

export const textResult = (text: string, isError = false) => ({
  output: [{ type: "text" as const, text }],
  ...(isError ? { isError: true as const } : {}),
});

export const extractAssistantText = (message: AssistantMessage | undefined): string => {
  if (!message) return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
};

export const resolveRunKey = async (
  api: Pick<ToolExecutionApi, "snapshot" | "conversationId">,
  context: Context,
): Promise<string> => {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  return String(live?.run?.first ?? live?.run?.taskId ?? 0);
};

export const resetBufferForRun = (buf: ShiguangRunBuffer, runKey: string, now: number): void => {
  if (buf.runKey === runKey) return;
  buf.runKey = runKey;
  buf.startedAt = now;
  buf.parts = [];
  buf.conclusion = null;
  buf.memoryVersions = {};
  buf.modifiedMemoryPaths = [];
  buf.publishedArtifactRefs = [];
};

export const mutateRunBuffer = async (
  api: ToolExecutionApi,
  context: Context,
  mutator: (buf: ShiguangRunBuffer) => void,
): Promise<void> => {
  const runKey = await resolveRunKey(api, context);
  await api.commit(async (tx) => {
    const buf = await tx.doc(ShiguangRunBufferDoc, api.conversationId);
    resetBufferForRun(buf as unknown as ShiguangRunBuffer, runKey, api.now());
    mutator(buf as unknown as ShiguangRunBuffer);
  }, context);
};

export const refKey = (ref: ArtifactRef) => `${ref.artifact_id}:${ref.version}`;
export const formatRefs = (refs: ArtifactRef[]) =>
  refs.map(({ artifact_id, version }) => `${artifact_id} v${version}`).join("、");

export const formatTriggerLines = (
  inputs: ShiguangUserInputData[],
  callbacks: ShiguangTaskCallbackData[] = [],
): string[] => [
  ...inputs.map((item) => {
    switch (item.trigger_type) {
      case "user_message":
        return item.trigger_source === "task_reply"
          ? "- 用户在任务线程中追加了指示。"
          : item.channel === "feishu"
            ? "- 用户通过飞书私聊发来一条消息。"
            : "- 用户发来一条主对话消息。";
      case "moment_handoff":
        return `- 用户从拾光引用了 ${item.source_moment_ids.length} 条记录，仅以本次附带的内容作为引用。`;
      case "follow_up_timer":
        return `- 到期跟进预约：${item.display}。请先核查用户是否已完成，若无价值就不要给用户发消息。`;
      case "routine_schedule":
        return "- 定时任务被触发。请执行任务指令；若没有值得打扰用户的事，就不要给用户发消息。";
      case "dreaming":
        return "- 夜间 Dreaming 记忆整理已被触发。";
      default:
        return `- 触发：${item.trigger_type}`;
    }
  }),
  ...inputs.flatMap((item) =>
    item.source_artifact_refs?.length
      ? [`- 引用交付：${formatRefs(item.source_artifact_refs)}`]
      : [],
  ),
  ...callbacks.map(
    (cb) =>
      `- 后台任务回执：[${cb.status}] ${cb.title}（${cb.task_id}）：${truncate(cb.summary, 200)}` +
      (cb.published_artifact_refs?.length
        ? `，已交付：${formatRefs(cb.published_artifact_refs)}`
        : ""),
  ),
];

export const readActiveRunInputs = async (
  api: Pick<HookApi, "entries">,
  firstEntryId: number | undefined,
  lastEntryId: number | undefined,
  context: Context,
): Promise<{
  inputs: ShiguangUserInputData[];
  callbacks: ShiguangTaskCallbackData[];
  assistantSteps: number;
  tokensUsed: number;
  triggerLines: string[];
}> => {
  if (firstEntryId === undefined) {
    return { inputs: [], callbacks: [], assistantSteps: 0, tokensUsed: 0, triggerLines: [] };
  }
  const page = await api.entries(
    {
      order: "ascending",
      minEntryId: firstEntryId as never,
      ...(lastEntryId !== undefined ? { maxEntryId: lastEntryId as never } : {}),
    },
    200,
    undefined,
    context,
  );
  const inputs: ShiguangUserInputData[] = [];
  const callbacks: ShiguangTaskCallbackData[] = [];
  let assistantSteps = 0;
  let tokensUsed = 0;
  for (const entry of page.items) {
    if (UserInputEntry.is(entry)) {
      inputs.push(entry.data);
    } else if (TaskCallbackEntry.is(entry)) {
      callbacks.push(entry.data);
    } else if (AssistantEntry.is(entry)) {
      assistantSteps += 1;
      const msg = entry.model?.[0] as AssistantMessage | undefined;
      if (msg?.usage) {
        tokensUsed += msg.usage.totalTokens || msg.usage.input + msg.usage.output;
      }
    }
  }
  return {
    inputs,
    callbacks,
    assistantSteps,
    tokensUsed,
    triggerLines: formatTriggerLines(inputs, callbacks),
  };
};

export const readMeta = async (
  read: Pick<HookApi | ToolExecutionApi, "snapshot" | "conversationId">,
  context: Context,
): Promise<ShiguangSessionMeta> =>
  (await read.snapshot(ShiguangSessionMetaDoc, read.conversationId, context)) ??
  ShiguangSessionMetaDoc.definition.initial();

export const resolveLineageFromInputs = (
  meta: ShiguangSessionMeta,
  inputs: ShiguangUserInputData[],
  isFinal: boolean,
): {
  lineage: MessageLineage;
  sourceMomentIds: string[];
  sourceArtifactRefs: ArtifactRef[];
  batchedCount: number;
} => {
  const last = inputs.at(-1);
  const sourceMomentIds =
    inputs.length > 0
      ? [...new Set(inputs.flatMap((item) => item.source_moment_ids ?? []))]
      : [...(meta.sourceMomentIds ?? [])];
  const refs =
    inputs.length > 0
      ? inputs.flatMap((item) => item.source_artifact_refs ?? [])
      : (meta.sourceArtifactRefs ?? []);
  const sourceArtifactRefs = [...new Map(refs.map((ref) => [refKey(ref), ref])).values()];
  const sourceChannel: Channel = last?.channel ?? meta.sourceChannel ?? "web";
  return {
    lineage: {
      turn_id: last?.turn_id ?? meta.turnId ?? newId("turn"),
      trigger_type: last?.trigger_type ?? meta.triggerType,
      trigger_source: last?.trigger_source ?? meta.triggerSource,
      origin_message_id: last?.origin_message_id ?? meta.originMessageId,
      source_channel: sourceChannel,
      is_final: isFinal,
    },
    sourceMomentIds,
    sourceArtifactRefs,
    batchedCount: Math.max(1, inputs.length),
  };
};
