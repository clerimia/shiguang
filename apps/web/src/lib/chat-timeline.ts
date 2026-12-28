import type { ArtifactRef, OutboxMessage, UserMessage } from "@shiguang/shared";

export const artifactRefKey = (ref: ArtifactRef): string => `${ref.artifact_id}:${ref.version}`;

export const dedupeArtifactRefs = (refs: readonly ArtifactRef[] | undefined): ArtifactRef[] => {
  if (!refs) return [];
  const seen = new Set<string>();
  const result: ArtifactRef[] = [];
  for (const ref of refs) {
    const key = artifactRefKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result;
};

export type TimelineItem =
  | { kind: "user"; id: string; created_at: string; message: UserMessage }
  | { kind: "assistant"; id: string; created_at: string; message: OutboxMessage };

export const buildChatTimeline = (
  userMessagesInput: UserMessage[],
  assistantMessages: OutboxMessage[],
): TimelineItem[] => {
  const userMessages = [...userMessagesInput].sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
  );
  const byTurn = new Map<string, OutboxMessage[]>();
  for (const message of assistantMessages) {
    const turn = message.lineage.turn_id;
    const list = byTurn.get(turn) ?? [];
    list.push(message);
    byTurn.set(turn, list);
  }
  for (const list of byTurn.values()) {
    list.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }

  const placed = new Set<string>();
  const seenAssistants = new Set<string>();
  const seenUsers = new Set<string>();
  const blocks: Array<{ sortTime: number; order: number; items: TimelineItem[] }> = [];
  let seq = 0;

  for (const message of userMessages) {
    if (seenUsers.has(message.id)) continue;
    seenUsers.add(message.id);
    const items: TimelineItem[] = [
      {
        kind: "user",
        id: message.id,
        created_at: message.created_at,
        message,
      },
    ];
    if (message.turn_id) {
      for (const record of byTurn.get(message.turn_id) ?? []) {
        if (seenAssistants.has(record.id)) continue;
        seenAssistants.add(record.id);
        placed.add(record.id);
        items.push({
          kind: "assistant",
          id: record.id,
          created_at: record.created_at,
          message: record,
        });
      }
    }
    blocks.push({
      sortTime: Date.parse(message.created_at),
      order: seq++,
      items,
    });
  }

  for (const record of assistantMessages) {
    if (placed.has(record.id) || seenAssistants.has(record.id)) continue;
    seenAssistants.add(record.id);
    blocks.push({
      sortTime: Date.parse(record.created_at),
      order: seq++,
      items: [
        {
          kind: "assistant",
          id: record.id,
          created_at: record.created_at,
          message: record,
        },
      ],
    });
  }

  blocks.sort((a, b) => a.sortTime - b.sortTime || a.order - b.order);
  return blocks.flatMap((block) => block.items);
};
