import { lazy } from "react";
export { artifactsApi } from "./api";
export const ArtifactsPage = lazy(async () => ({
  default: (await import("./ArtifactsPage")).ArtifactsPage,
}));
export const loadArtifactDetail = () => import("./ArtifactDetailPage");
export const ArtifactDetailPage = lazy(async () => ({
  default: (await loadArtifactDetail()).ArtifactDetailPage,
}));
export { artifactPath, artifactVersionQuery } from "./queries";
