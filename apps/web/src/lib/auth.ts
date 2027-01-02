import { queryKeys } from "@/lib/query-keys";
import { authApi } from "@/features/auth";
import { useQuery } from "@tanstack/react-query";

export const safeNextPath = (raw: string | null | undefined): string => {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) return "/";
  if (trimmed === "/login" || trimmed.startsWith("/login?") || trimmed.startsWith("/login/")) {
    return "/";
  }
  return trimmed;
};

export const useBootstrap = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: queryKeys.bootstrap,
    queryFn: () => authApi.bootstrap(),
    retry: false,
    staleTime: 30_000,
  });

export const authErrorStatus = (error: unknown): number | null =>
  typeof error === "object" &&
  error !== null &&
  "status" in error &&
  typeof (error as { status: unknown }).status === "number"
    ? (error as { status: number }).status
    : null;
