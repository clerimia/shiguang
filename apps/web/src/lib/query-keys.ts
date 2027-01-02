import type { QueryClient } from "@tanstack/react-query";

export const queryKeys = {
  bootstrap: ["bootstrap"] as const,
  chat: ["chat"] as const,
  tasks: ["tasks"] as const,
  task: (id: string) => ["task", id] as const,
  approvals: ["approvals"] as const,
  briefings: ["briefings"] as const,
  memories: ["memories"] as const,
  memory: (path?: string) =>
    path === undefined ? (["memory"] as const) : (["memory", path] as const),
  stream: ["stream"] as const,
  streamThreads: ["stream-threads"] as const,
  streamTags: ["stream-tags"] as const,
  streamThread: (id?: string) =>
    id === undefined ? (["stream-thread"] as const) : (["stream-thread", id] as const),
  artifacts: ["artifacts"] as const,
  artifact: (id: string) => ["artifact", id] as const,
  artifactVersion: (id: string, version: number | null) =>
    ["artifact", id, "version", version] as const,
  artifactShare: (id: string) => ["artifact-share", id] as const,
  settingsOverview: ["settings", "overview"] as const,
  settingsModel: ["settings", "model"] as const,
  settingsMachine: ["settings", "machine"] as const,
  welcomeMachines: ["welcome-machines"] as const,
  push: ["push"] as const,
};

export const invalidateStreamQueries = (queryClient: QueryClient): Promise<void> =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.stream }),
    queryClient.invalidateQueries({ queryKey: queryKeys.streamThreads }),
    queryClient.invalidateQueries({ queryKey: queryKeys.streamTags }),
    queryClient.invalidateQueries({ queryKey: queryKeys.streamThread() }),
  ]).then(() => undefined);

/**
 * Invalidate filtered artifact lists and each live artifact detail key.
 * Uses `exact: true` for `["artifact", id]` so immutable version entries
 * (`["artifact", id, "version", n]`) are never refetched.
 */
export const invalidateArtifactQueries = (
  queryClient: QueryClient,
  ids: Iterable<string>,
): Promise<void> => {
  const uniqueIds = new Set(ids);
  if (uniqueIds.size === 0) return Promise.resolve();
  const tasks = [queryClient.invalidateQueries({ queryKey: queryKeys.artifacts })];
  for (const id of uniqueIds) {
    tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.artifact(id), exact: true }));
  }
  return Promise.all(tasks).then(() => undefined);
};

export const invalidateMachineQueries = (queryClient: QueryClient): Promise<void> =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.settingsMachine }),
    queryClient.invalidateQueries({ queryKey: queryKeys.settingsOverview }),
    queryClient.invalidateQueries({ queryKey: queryKeys.welcomeMachines }),
  ]).then(() => undefined);
