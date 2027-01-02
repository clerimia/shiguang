import type {
  ArtifactDetail,
  ArtifactListQuery,
  ArtifactListResponse,
  ArtifactRevision,
  ArtifactSummary,
  PublishArtifactInput,
  SuccessResponse,
} from "@shiguang/shared";
import { request, qs } from "@/lib/api";
export const artifactsApi = {
  /* Artifacts */
  listArtifacts: (params: ArtifactListQuery = {}) =>
    request<ArtifactListResponse>(
      `/api/artifacts${qs({
        type: params.type,
        category: params.category,
        task_id: params.task_id,
        q: params.q,
        cursor: params.cursor,
        limit: params.limit,
      })}`,
    ),
  publishArtifact: (input: PublishArtifactInput) =>
    request<{ artifact: ArtifactSummary; revision: ArtifactRevision; isNew: boolean }>(
      "/api/artifacts",
      { method: "POST", body: input },
    ),
  artifactDetail: (id: string) =>
    request<ArtifactDetail>(`/api/artifacts/${encodeURIComponent(id)}`),
  artifactVersion: async (id: string, version: number): Promise<ArtifactRevision> => {
    const res = await request<{ artifact: ArtifactSummary; revision: ArtifactRevision }>(
      `/api/artifacts/${encodeURIComponent(id)}/versions/${version}`,
    );
    return res.revision;
  },
  artifactDownloadUrl: (id: string, version: number) =>
    `/api/artifacts/${encodeURIComponent(id)}/versions/${version}/download`,
  deleteArtifact: (id: string) =>
    request<SuccessResponse>(`/api/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
