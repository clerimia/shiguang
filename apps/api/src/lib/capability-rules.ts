import type { SkillItem } from "@shiguang/shared";

export const isMcpToolAllowed = (
  policy: { enabled: boolean; allowedTools: readonly string[] | null },
  toolName: string,
): boolean =>
  policy.enabled &&
  Boolean(toolName) &&
  policy.allowedTools !== null &&
  (policy.allowedTools.length === 0 || policy.allowedTools.includes(toolName));

export type SkillLoadResult =
  | { status: "missing" }
  | { status: "disabled"; skill: SkillItem }
  | { status: "loaded"; skill: SkillItem; content_md: string };
