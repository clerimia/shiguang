import { artifactsApi } from "./api";
import {
  artifactShareStateSchema,
  createArtifactShareResponseSchema,
  revokeArtifactShareResponseSchema,
  type ArtifactRef,
  type ArtifactShareState,
} from "@shiguang/shared";
import { queryOptions } from "@tanstack/react-query";
import { request } from "@/lib/api";
import { queryKeys } from "@/lib/query-keys";
export type { ArtifactCategory } from "@shiguang/shared";
export const artifactPath = (id: string, version?: number | null) =>
  `/artifacts/${encodeURIComponent(id)}${version === null || version === undefined ? "" : `?v=${version}`}`;

export const readArtifactVersion = (
  search: string,
): { version: number | null; error: string | null } => {
  const values = new URLSearchParams(search).getAll("v");
  if (values.length === 0) return { version: null, error: null };
  const version = Number(values[0]);
  if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0]!) || !Number.isSafeInteger(version)) {
    return { version: null, error: "版本参数无效" };
  }
  return { version, error: null };
};

export const artifactVersionQuery = (id: string, version: number | null) =>
  queryOptions({
    queryKey: queryKeys.artifactVersion(id, version),
    queryFn: async () => {
      if (version === null) throw new Error("版本参数无效");
      const revision = await artifactsApi.artifactVersion(id, version);
      if (revision.artifact_id !== id || revision.version !== version)
        throw new Error("交付版本不匹配");
      return revision;
    },
    enabled: Boolean(id) && version !== null,
    retry: false,
  });

const sharePath = (id: string) => `/api/artifacts/${encodeURIComponent(id)}/share`;

export const artifactShareQuery = (id: string) =>
  queryOptions({
    queryKey: queryKeys.artifactShare(id),
    queryFn: async ({ signal }) =>
      artifactShareStateSchema.parse(await request(sharePath(id), { cache: "no-store", signal })),
    gcTime: 0,
    staleTime: "static",
    retry: false,
  });

export const changeArtifactShare = async (
  { artifact_id, version }: ArtifactRef,
  state: ArtifactShareState,
  action: "publish" | "revoke",
) => {
  const path = sharePath(artifact_id);
  const { share, share_epoch } = state;
  if (action === "revoke") {
    if (!share) throw new Error("分享已撤销");
    return revokeArtifactShareResponseSchema.parse(
      await request(path, {
        method: "DELETE",
        cache: "no-store",
        headers: { "If-Match": share.binding_id },
      }),
    );
  }
  if (share) {
    return artifactShareStateSchema.parse(
      await request(path, {
        method: "PUT",
        cache: "no-store",
        body: { version, binding_id: share.binding_id },
      }),
    );
  }
  return createArtifactShareResponseSchema.parse(
    await request(path, {
      method: "POST",
      cache: "no-store",
      body: { version, expected_share_epoch: share_epoch },
    }),
  );
};
