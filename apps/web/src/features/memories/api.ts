import type {
  MemoryDeleteQuery,
  MemoryFile,
  MemoryFolderCreateRequest,
  MemoryImportOptions,
  MemoryImportResponse,
  MemorySearchResponse,
  MemoryTree,
  SuccessResponse,
} from "@shiguang/shared";
import { request, qs } from "@/lib/api";
export const memoriesApi = {
  /* Memory */
  memoryTree: () => request<MemoryTree>("/api/memories"),
  createMemoryFolder: (input: MemoryFolderCreateRequest) =>
    request<SuccessResponse>("/api/memories/folders", { method: "POST", body: input }),
  deleteMemoryFolder: (name: string) =>
    request<SuccessResponse>(`/api/memories/folders/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  searchMemories: (q: string, folder?: string, limit?: number) =>
    request<MemorySearchResponse>(`/api/memories/search${qs({ q, folder, limit })}`),
  importMemory: (file: File, options: MemoryImportOptions) => {
    const body = new FormData();
    body.set("file", file);
    if (options.folder) body.set("folder", options.folder);
    body.set("organize", String(options.organize));
    return request<MemoryImportResponse>("/api/memories/import", { method: "POST", body });
  },
  memoryFile: (path: string) => request<MemoryFile>(`/api/memories/file${qs({ path })}`),
  saveMemory: (path: string, contentMd: string, expectedVersion: number) =>
    request<{ file: MemoryFile }>("/api/memories/file", {
      method: "PUT",
      body: { path, content_md: contentMd, expected_version: expectedVersion },
    }),
  deleteMemory: (query: MemoryDeleteQuery) =>
    request<SuccessResponse>(`/api/memories/file${qs(query)}`, { method: "DELETE" }),
};
