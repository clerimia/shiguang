import {
  artifactRefsSchema,
  type ArtifactRef,
  type Channel,
  type TaskEffort,
} from "@shiguang/shared";

export const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export const readArtifactRefs = (raw: string): ArtifactRef[] =>
  artifactRefsSchema.parse(JSON.parse(raw));

export const encodeArtifactRefs = (refs: ArtifactRef[]): string =>
  JSON.stringify(artifactRefsSchema.parse(refs));

export const normalizeChannel = (value: string | null | undefined): Channel =>
  value === "feishu" ? "feishu" : "web";

export const normalizeEffort = (value: string | null | undefined): TaskEffort =>
  value === "low" || value === "high" ? value : "medium";
