import { lazy } from "react";
export { briefingApi } from "./api";
export const BriefingPage = lazy(async () => ({
  default: (await import("./BriefingPage")).BriefingPage,
}));
export const DiaryDetailPage = lazy(async () => ({
  default: (await import("./DiaryDetailPage")).DiaryDetailPage,
}));
