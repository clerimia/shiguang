import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { useCare } from "./care";

export const useSelfBootstrap = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: ["bootstrap", "self"],
    queryFn: () => api.bootstrap(null),
    retry: false,
    staleTime: 30_000,
  });

export const useBootstrap = () => {
  const { careMemberId } = useCare();
  const selfBootstrap = useSelfBootstrap();
  const careBootstrap = useQuery({
    queryKey: ["bootstrap", careMemberId ?? "self"],
    queryFn: () => api.bootstrap(careMemberId),
    enabled: Boolean(careMemberId),
    retry: false,
    staleTime: 30_000,
  });
  return careMemberId ? careBootstrap : selfBootstrap;
};

export const authErrorStatus = (error: unknown): number | null =>
  typeof error === "object" &&
  error !== null &&
  "status" in error &&
  typeof (error as { status: unknown }).status === "number"
    ? (error as { status: number }).status
    : null;
