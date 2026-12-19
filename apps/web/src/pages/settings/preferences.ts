import type { Bootstrap, MemberPreferences } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useToast } from "@/components/toast";
export const FONT_SCALE_OPTIONS: Array<{ value: "normal" | "large"; label: string }> = [
  { value: "normal", label: "标准" },
  { value: "large", label: "偏大" },
];

export function usePreferences() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: (input: MemberPreferences) => api.updateMyPreferences(input),
    onSuccess: async (updatedMember) => {
      queryClient.setQueryData(["bootstrap", "self"], (current: Bootstrap | undefined) =>
        current ? { ...current, me: updatedMember } : current,
      );
      await queryClient.invalidateQueries({ queryKey: ["bootstrap", "self"] });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });
}
