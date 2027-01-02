import type { TimelineItem } from "./chat-timeline";

export const matchesMessageQuery = (item: TimelineItem, query: string): boolean => {
  if (!query) return true;
  if (item.kind === "user") {
    return item.message.content.toLowerCase().includes(query);
  }
  return item.message.parts.some((part) => {
    switch (part.type) {
      case "text":
      case "question":
        return part.text.toLowerCase().includes(query);
      case "task_status":
        return (
          part.title.toLowerCase().includes(query) || part.summary.toLowerCase().includes(query)
        );
      case "artifact":
        return (
          part.title.toLowerCase().includes(query) ||
          (part.summary?.toLowerCase().includes(query) ?? false)
        );
      case "briefing":
        return (
          part.highlights.some((line) => line.toLowerCase().includes(query)) ||
          part.pending_reminders.some((r) => r.title.toLowerCase().includes(query))
        );
      case "memory_update":
        return part.paths.some((p) => p.toLowerCase().includes(query));
      case "approval_request":
        return (
          part.tool_name.toLowerCase().includes(query) ||
          part.action_summary.toLowerCase().includes(query)
        );
    }
  });
};
