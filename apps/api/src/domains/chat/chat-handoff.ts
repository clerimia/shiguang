import {
  newId,
  type AcceptedResponse,
  type ArtifactRef,
  type ArtifactRevision,
  type ArtifactSummary,
  type Channel,
  type ChatSendRequest,
} from "@shiguang/shared";
import { ApiError, badRequest } from "../../lib/errors";
import { truncate } from "../../lib/text";

export interface ChatHandoffMoment {
  id: string;
  happened_at: string;
  content: string;
  tags: string[];
  attachment_summaries: string[];
  thread_title: string | null;
}

export interface ResolvedArtifactRef {
  artifact: ArtifactSummary;
  revision: ArtifactRevision;
}

export interface ChatHandoffDeps {
  resolveMomentHandoff: (
    momentIds: string[],
    threadIds: string[],
  ) => Promise<ChatHandoffMoment[] | null>;
  getArtifactRevision: (artifactId: string, version: number) => Promise<ResolvedArtifactRef | null>;
  findSubmissionByRequest: (
    channel: Channel,
    requestId: string,
  ) => Promise<AcceptedResponse | null>;
}

export type PreparedChatHandoff =
  | { kind: "accepted"; response: AcceptedResponse }
  | {
      kind: "ready";
      channel: Channel;
      requestId: string;
      display: string;
      modelContent: string;
      triggerType: "moment_handoff" | "user_message";
      momentIds: string[];
      artifactRefs: ArtifactRef[];
      observedArtifactHeads: Record<string, number>;
    };

export const observedArtifactHeads = (refs: ResolvedArtifactRef[]): Record<string, number> =>
  Object.fromEntries(refs.map(({ artifact }) => [artifact.id, artifact.current_version]));

export const dedupeArtifactRefs = (refs: ArtifactRef[]): ArtifactRef[] => [
  ...new Map(refs.map((ref) => [`${ref.artifact_id}:${ref.version}`, ref])).values(),
];

export const formatMomentHandoff = (moments: ChatHandoffMoment[]): string =>
  moments
    .map((moment, index) => {
      const thread = moment.thread_title ? ` · 线索：${moment.thread_title}` : "";
      return [
        `【拾光记录 ${index + 1} · ${moment.happened_at}${thread}】`,
        moment.content,
        moment.tags.length ? `  标签：${moment.tags.map((tag) => `#${tag}`).join(" ")}` : "",
        moment.attachment_summaries.length
          ? `  附件：${moment.attachment_summaries.join("；")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

export const formatArtifactHandoff = (details: ResolvedArtifactRef[]): string =>
  details
    .map((detail, index) => {
      const rev = detail.revision;
      const body =
        rev.content_text !== null
          ? truncate(rev.content_text, 4000)
          : `（二进制文件 ${rev.mime_type}，${rev.size_bytes} bytes，下载：${rev.download_url}）`;
      // DEF-02（未批准的现状缺陷边界，非长期预期行为）：此处保留读取主表当前头 detail.artifact.title 而非 rev.title，引用旧版本时会展示新标题。
      return `【引用产出物 ${index + 1} · ${detail.artifact.title} (id=${detail.artifact.id}, v${rev.version})】\n${body}`;
    })
    .join("\n\n");

export const validateArtifactRefs = async (
  refs: ArtifactRef[],
  getArtifactRevision: ChatHandoffDeps["getArtifactRevision"],
): Promise<ResolvedArtifactRef[]> => {
  const unique = dedupeArtifactRefs(refs);
  const all = await Promise.all(
    unique.map((ref) => getArtifactRevision(ref.artifact_id, ref.version)),
  );
  if (all.some((item) => !item)) {
    throw badRequest("引用的交付版本已失效，请移除后重试");
  }
  return all.flatMap((item) =>
    item ? [{ artifact: item.artifact, revision: item.revision }] : [],
  );
};

export const prepareChatHandoff = async (
  input: ChatSendRequest,
  deps: ChatHandoffDeps,
): Promise<PreparedChatHandoff> => {
  const text = input.text?.trim() ?? "";
  const selectedIds = [...new Set(input.handoff_moment_ids)];
  const threadIds = [...new Set(input.handoff_thread_ids)];
  const artifactRefs = dedupeArtifactRefs(input.artifact_refs ?? []);
  const channel: Channel = input.channel ?? "web";
  if (!text && selectedIds.length === 0 && threadIds.length === 0 && artifactRefs.length === 0) {
    throw new ApiError(400, "EMPTY_MESSAGE", "消息不能为空");
  }

  const requestId = `chat:${channel}:${input.client_event_id ?? newId("client")}`;
  const moments = await deps.resolveMomentHandoff(selectedIds, threadIds);
  if (!moments) {
    // 拾光记录可能在重试到达前已被删除；携带 client_event_id 时优先回放原受理回执，避免重复开启对话。
    if (input.client_event_id) {
      const existing = await deps.findSubmissionByRequest(channel, requestId);
      if (existing) {
        return { kind: "accepted", response: existing };
      }
    }
    throw badRequest("引用的记录或线索已失效或为空，请移除后重试");
  }
  const momentIds = moments.map((moment) => moment.id);
  // DEF-03（未批准的现状缺陷边界，非长期预期行为）：缺失交付版本时直接抛 400，未在抛错前查询 findSubmissionByRequest，导致已受理后删除交付的同 client_event_id 重试无法返回原回执。
  const selectedArtifacts = await validateArtifactRefs(artifactRefs, deps.getArtifactRevision);

  const display =
    text ||
    (threadIds.length > 0 && selectedIds.length === 0
      ? `想和你聊聊这 ${threadIds.length} 条拾光线索。`
      : momentIds.length > 0
        ? `想和你聊聊这 ${momentIds.length} 条拾光记录。`
        : `请结合这 ${artifactRefs.length} 份交付继续。`);

  const contextBlocks: string[] = [display];
  if (moments.length > 0) {
    contextBlocks.push(
      `以下是用户本次选中的拾光记录（按发生时间排序，只读事实源）：\n\n${formatMomentHandoff(moments)}`,
    );
  }
  if (selectedArtifacts.length > 0) {
    contextBlocks.push(`以下是用户本次引用的交付：\n\n${formatArtifactHandoff(selectedArtifacts)}`);
  }

  return {
    kind: "ready",
    channel,
    requestId,
    display,
    modelContent: contextBlocks.join("\n\n"),
    triggerType: moments.length > 0 ? "moment_handoff" : "user_message",
    momentIds,
    artifactRefs,
    observedArtifactHeads: observedArtifactHeads(selectedArtifacts),
  };
};
