import { queryKeys } from "@/lib/query-keys";
import type { GeneralSettingsUpdate } from "./api";
import { settingsApi } from "@/features/settings/api";
import type { Bootstrap } from "@shiguang/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useToast } from "@/components/toast";

export const FONT_SCALE_OPTIONS: Array<{ value: "normal" | "large"; label: string }> = [
  { value: "normal", label: "标准" },
  { value: "large", label: "偏大" },
];

export function usePreferences() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: (input: GeneralSettingsUpdate) => settingsApi.updateGeneralSettings(input),
    onSuccess: async (updated) => {
      queryClient.setQueryData(queryKeys.bootstrap, (current: Bootstrap | undefined) =>
        current
          ? {
              ...current,
              owner: {
                ...current.owner,
                display_name: updated.owner_display_name,
                font_scale: updated.font_scale,
              },
              bot: {
                ...current.bot,
                name: updated.bot_name,
                briefing_time: updated.briefing_time,
                evening_briefing_time: updated.evening_briefing_time,
                timezone: updated.timezone,
              },
            }
          : current,
      );
      await queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap });
      toast("已保存", "success");
    },
    onError: (error) => toast(error instanceof Error ? error.message : "保存失败", "error"),
  });
}
