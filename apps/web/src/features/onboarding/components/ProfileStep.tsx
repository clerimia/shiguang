import { memoriesApi } from "@/features/memories";
import { queryKeys } from "@/lib/query-keys";
import { useQuery } from "@tanstack/react-query";
import { type Dispatch, type SetStateAction, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

import { AvatarMark } from "./WelcomeChrome";
import {
  buildDraftProfileMarkdown,
  mergeLoadedProfileIntoDraft,
  type WelcomeDraft,
} from "../welcome-draft";

export function ProfileStep({
  draft,
  setDraft,
  onImport,
  conflict,
  review,
}: {
  draft: WelcomeDraft;
  setDraft: Dispatch<SetStateAction<WelcomeDraft>>;
  onImport: () => void;
  conflict: boolean;
  review: boolean;
}) {
  const file = useQuery({
    queryKey: queryKeys.welcomeProfile,
    queryFn: () => memoriesApi.memoryFile("PROFILE.md"),
    retry: false,
  });
  useEffect(() => {
    if (!file.data || draft.profileText || draft.profileMode === "preserve") return;
    setDraft((current) => mergeLoadedProfileIntoDraft(current, file.data!));
  }, [file.data, draft.profileMode, draft.profileText, setDraft]);
  const generated = draft.profileText || buildDraftProfileMarkdown(draft);
  return (
    <div className="space-y-5">
      <AvatarMark avatar={draft.avatar} avatarUrl={draft.avatarUrl} size="small" />
      <h1 className="text-3xl font-normal text-heading">
        {draft.ownerName.trim()
          ? `${draft.ownerName.trim()}，这是我刚认识的你。`
          : "这是我刚认识的你。"}
      </h1>
      <div className="rounded-2xl bg-white/60 p-5 shadow-soft">
        <h2 className="text-lg font-medium text-heading">我对你的了解</h2>
        {conflict && (
          <p role="alert" className="mt-3 text-sm text-warning">
            画像已被修改，请重新核对或保留现有画像。
          </p>
        )}
        <Textarea
          aria-label="初步了解"
          className="mt-3 min-h-44 border-0 bg-transparent p-0 shadow-none focus-visible:ring-0"
          value={generated}
          readOnly={review}
          onChange={(event) =>
            setDraft((current) => ({
              ...current,
              profileText: event.target.value,
              profileMode: "initialize",
            }))
          }
        />
        <div className="mt-3 flex flex-wrap gap-2">
          {review && (
            <a
              className="inline-flex h-7 items-center rounded-full px-2.5 text-xs font-medium text-brand hover:bg-brand-soft"
              href="/memories?path=PROFILE.md"
            >
              在记忆中编辑
            </a>
          )}
          {!review && (
            <>
              <Button
                variant="link"
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    profileText: buildDraftProfileMarkdown(current),
                    profileMode: "initialize",
                  }))
                }
              >
                恢复预览
              </Button>
              <Button variant="ghost" onClick={onImport}>
                导入记忆
              </Button>
              {file.data && (
                <Button
                  variant="ghost"
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      profileMode: "preserve",
                      profileText: file.data!.content_md,
                      profileVersion: file.data!.version,
                    }))
                  }
                >
                  保留现有画像
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
