import type { Bootstrap, OnboardingCompleteRequest } from "@shiguang/shared";
import { request } from "@/lib/api";
export type AvatarUploadResponse = {
  id?: string;
  avatar_id?: string;
  avatar_url?: string;
  url?: string;
  avatar?: { id?: string; url?: string };
};

export const onboardingApi = {
  completeOnboarding: (input: OnboardingCompleteRequest) =>
    request<Bootstrap>("/api/onboarding/complete", { method: "POST", body: input }),
  uploadAvatar: (file: File) => {
    const body = new FormData();
    body.set("file", file);
    return request<AvatarUploadResponse>("/api/settings/avatar", { method: "POST", body });
  },
};
